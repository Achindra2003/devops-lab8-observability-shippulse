// Validation suite for Lab 8: proves the monitoring works on the live cluster, end to end.
// It does not trust configuration: it injects real failures into the running service and checks that
// metrics move, the right alert fires, Alertmanager delivers it to the right receiver (once), symptoms
// are inhibited, and the resolve notification arrives.
//
//   node scripts/validate-observability.js            full run (about 15 minutes, 4 real incidents)
//   node scripts/validate-observability.js --quick    stack + instrumentation + one incident (used in CI)
import fs from 'node:fs';
import http from 'node:http';
import {
  header, section, info, check, summary, sleep, sh, secs, pct, URL, getJson, waitFor,
  promQuery, scalar, promAlerts, alertState, amAlerts, amStatus, delivered, heartbeat, grafana,
  appPods, podPost, chaos, resetChaos, kubectlJson, waitScrapes,
} from './lib.js';
import { dashboardQueries } from './dashboard-lint.js';

const quick = process.argv.includes('--quick');
header(`npm run validate${quick ? ' -- --quick' : ''}: Prometheus, Alertmanager and Grafana, checked against real incidents`);

// Right after a deploy, terminated Pods linger as down targets and rate() needs two samples.
// Wait until Prometheus sees exactly the 3 current Pods, all up, and the black-box ratio exists.
const warm = await waitFor(async () => {
  const t = (await getJson(`${URL.prom}/api/v1/targets?state=active`))?.data?.activeTargets || [];
  const app = t.filter((x) => x.labels.job === 'shippulse');
  return app.length === 3 && app.every((x) => x.health === 'up')
    && (await promQuery('namespace:shippulse_synthetic_failure_ratio:rate1m'))?.length
    && (await scalar('namespace:shippulse_ship_error_ratio:rate5m')) === 0    // a previous run's errors have left the window
    // after a fresh rollout: 1m rate windows hold only the new Pods, and the restarted alert-sink has seen a Watchdog
    && (await scalar('min(time() - kube_pod_start_time{namespace="shippulse"})')) > 90
    && (await heartbeat())?.ageSeconds != null;
}, { timeoutMs: 420_000 });
info(`warm-up: targets settled and recording rules populated after ${secs(warm.ms)}`);

// ======================================================================================
section('1. The monitoring stack is up and wired to ShipPulse');
{
  const pods = kubectlJson('-n monitoring get pods').items;
  const ready = pods.filter((p) => p.status.containerStatuses?.every((c) => c.ready));
  check('every monitoring Pod is Ready', ready.length === pods.length && pods.length >= 6, `${ready.length}/${pods.length} Ready`);

  const targets = (await getJson(`${URL.prom}/api/v1/targets?state=active`))?.data?.activeTargets || [];
  const up = (job) => targets.filter((t) => t.labels.job === job && t.health === 'up').length;
  const total = (job) => targets.filter((t) => t.labels.job === job).length;
  check('Prometheus scrapes every ShipPulse Pod (ServiceMonitor)', up('shippulse') === 3 && total('shippulse') === 3, `${up('shippulse')}/${total('shippulse')} up`);
  check('black-box (loadgen) and alert-sink targets are up', up('loadgen') === 1 && up('alert-sink') === 1,
    `loadgen ${up('loadgen')}/1, alert-sink ${up('alert-sink')}/1`);
  check('node-exporter on every node and kube-state-metrics are up', up('node-exporter') === 3 && up('kube-state-metrics') >= 1,
    `node-exporter ${up('node-exporter')}/3, kube-state-metrics ${up('kube-state-metrics')}`);
  const down = targets.filter((t) => t.health !== 'up').map((t) => t.labels.job);
  check('no target in the whole cluster is down', down.length === 0, down.length ? `down: ${down.join(', ')}` : `${targets.length} targets, all up`);

  const groups = (await getJson(`${URL.prom}/api/v1/rules`))?.data?.groups || [];
  const ours = groups.filter((g) => g.name.startsWith('shippulse.'));
  const rules = ours.flatMap((g) => g.rules);
  const unhealthy = rules.filter((r) => r.health !== 'ok');
  check('ShipPulse rule groups are loaded from the PrometheusRules and evaluate cleanly',
    ours.length === 3 && rules.length === 26 && unhealthy.length === 0,
    `${ours.map((g) => g.name).join(', ')} — ${rules.length} rules, ${unhealthy.length} unhealthy`);

  const status = await amStatus();
  const receivers = ['oncall-pager', 'team-chat', 'deadmans-switch', 'naive-inbox', 'platform-inbox'];
  check('Alertmanager runs the routing tree from monitoring/alertmanager/alertmanager.yml',
    // one replica = no gossip cluster ("disabled"); with replicas > 1 it must be "ready"
    ['ready', 'disabled'].includes(status?.cluster?.status) && receivers.every((r) => status.config.original.includes(`name: ${r}`)),
    `cluster ${status?.cluster?.status}, receivers ${receivers.join(', ')}`);

  const ds = (await grafana('/api/datasources')) || [];
  const dash = await grafana('/api/dashboards/uid/shippulse-slo');
  check('Grafana has the Prometheus and Alertmanager data sources', ds.some((d) => d.type === 'prometheus') && ds.some((d) => d.type === 'alertmanager'),
    ds.map((d) => `${d.name} (${d.type})`).join(', '));
  const panels = dash?.dashboard?.panels?.filter((p) => p.type !== 'row').length;
  check('the ShipPulse dashboard was provisioned from its ConfigMap', panels > 20, `"${dash?.dashboard?.title}" — ${panels} panels, provisioned: ${dash?.meta?.provisioned}`);

  // Every query on the dashboard, run against Prometheus: a panel that silently says "No data" is a bug.
  const json = JSON.parse(fs.readFileSync('k8s/dashboards/shippulse-slo.json', 'utf8'));
  const mayBeEmpty = /ALERTS\{alertname!~|alertsink_notifications_total/;   // empty is correct when nothing is wrong
  const empty = [];
  for (const q of dashboardQueries(json)) {
    const expr = q.expr.replaceAll('$namespace', 'shippulse').replaceAll('$__rate_interval', '1m');
    const r = await promQuery(expr);
    if (!r?.length && !mayBeEmpty.test(expr)) empty.push(`${q.panel} [${q.refId}]`);
  }
  const n = dashboardQueries(json).length;
  check('every dashboard query returns data', empty.length === 0, empty.length ? `no data: ${empty.join('; ')}` : `${n}/${n} queries answered`);

  const hb = await heartbeat();
  check("dead man's switch: Watchdog heartbeats are arriving at alert-sink", hb && !hb.stale, `last heartbeat ${hb?.ageSeconds} s ago`);
}

// ======================================================================================
section('2. The instrumentation is exact');
{
  resetChaos();
  const q = 'sum(shippulse_http_requests_total{job="shippulse", route="/version"})';
  const before = (await scalar(q)) ?? 0;
  // agent: false = a new TCP connection per request, so kube-proxy spreads them over the Pods
  // (with keep-alive all 40 would ride one connection to one Pod).
  for (let i = 0; i < 40; i++) {
    await new Promise((ok, fail) => http.get(`${URL.app}/version`, { agent: false }, (r) => r.resume().on('end', ok)).on('error', fail));
  }
  await waitScrapes();
  const after = (await scalar(q)) ?? 0;
  check('40 requests sent through the Service are counted exactly once across 3 Pods', after - before === 40, `counter delta ${after - before}`);

  const byPod = await promQuery('sum by (pod) (increase(shippulse_http_requests_total{job="shippulse", route="/version"}[1m]))');
  info(`spread over Pods: ${(byPod || []).map((r) => `${r.metric.pod.slice(-5)}=${Number(r.value[1]).toFixed(0)}`).join(', ')}`);

  const white = await scalar('namespace:shippulse_ship_requests:rate1m');
  const black = await scalar('sum(rate(shippulse_synthetic_requests_total{job="loadgen", route="/api/ship"}[1m]))');
  check('white-box (service) and black-box (synthetic users) agree on the shipment rate', white && black && Math.abs(white - black) / black < 0.1,
    `service ${white?.toFixed(2)}/s, synthetic users ${black?.toFixed(2)}/s`);
  const ratio = await scalar('namespace:shippulse_ship_error_ratio:rate5m');
  check('healthy baseline: error ratio is 0, not "no data"', ratio === 0, `5m error ratio ${ratio}`);
}

// ======================================================================================
async function waitFiring(alertname, timeoutMs) {
  return waitFor(async () => (await alertState(alertname)) === 'firing', { timeoutMs });
}
async function waitDelivered(opts, timeoutMs = 120_000) {
  return waitFor(async () => (await delivered(opts))[0], { timeoutMs, intervalMs: 3000 });
}

section('3. Incident A — every shipment fails (error-budget fast burn, critical)');
{
  const since = Date.now();
  const c = chaos('errorRate=1');
  info(`chaos errorRate=1 injected into ${c.applied}/${c.pods} Pods`);
  const fired = await waitFiring('ShipPulseErrorBudgetFastBurn', 300_000);
  check('ShipPulseErrorBudgetFastBurn fires in Prometheus', fired.value, `after ${secs(fired.ms)} (5m AND 1m windows above 14.4x, then for: 1m)`);
  const page = await waitDelivered({ receiver: 'oncall-pager', alertname: 'ShipPulseErrorBudgetFastBurn', status: 'firing', since });
  check('…and Alertmanager pages on-call (oncall-pager receiver)', page.value,
    page.value ? `delivered ${secs(page.value.receivedAt - since)} after the failure began` : 'not delivered');
  check('…to on-call only: team chat did not get the page',
    (await delivered({ receiver: 'team-chat', alertname: 'ShipPulseErrorBudgetFastBurn', since })).length === 0);

  if (!quick) {
    // 100 % of /api/ship fails = 85 % of synthetic requests fail: the black-box alert fires too, and the
    // slow burn follows. Both describe the same outage, so Alertmanager must inhibit them.
    const synth = await waitFiring('ShipPulseSyntheticProbeFailing', 180_000);
    const slow = await waitFiring('ShipPulseErrorBudgetSlowBurn', 420_000);
    info(`also firing in Prometheus: ShipPulseSyntheticProbeFailing (${synth.value ? 'yes' : 'no'}), ShipPulseErrorBudgetSlowBurn (${slow.value ? 'yes' : 'no'})`);
    await sleep(40_000);   // one group_interval: if they were going to be delivered, they would be by now
    const am = await amAlerts();
    const inhibited = (name) => am.find((a) => a.labels.alertname === name)?.status?.inhibitedBy?.length > 0;
    check('Alertmanager inhibits the symptoms (slow burn, synthetic probe) while the fast burn is firing',
      synth.value && slow.value && inhibited('ShipPulseSyntheticProbeFailing') && inhibited('ShipPulseErrorBudgetSlowBurn'),
      `inhibitedBy: probe=${inhibited('ShipPulseSyntheticProbeFailing')}, slow burn=${inhibited('ShipPulseErrorBudgetSlowBurn')}`);
    const extra = [...await delivered({ receiver: 'oncall-pager', since, status: 'firing' }), ...await delivered({ receiver: 'team-chat', since, status: 'firing' })]
      .flatMap((n) => n.alerts.map((a) => a.alertname)).filter((a) => a !== 'ShipPulseErrorBudgetFastBurn');
    const firingNow = (await promAlerts()).filter((a) => a.state === 'firing' && a.labels.service === 'shippulse').map((a) => a.labels.alertname);
    check('one page for one problem', extra.length === 0,
      `${new Set(firingNow).size} ShipPulse alerts firing (${[...new Set(firingNow)].join(', ')}) -> 1 notification to a human`);
  }

  const fixedAt = Date.now();
  resetChaos();
  info('chaos reset: shipments succeed again');
  const resolved = await waitDelivered({ receiver: 'oncall-pager', alertname: 'ShipPulseErrorBudgetFastBurn', status: 'resolved', since: fixedAt }, 300_000);
  check('the resolve notification reaches on-call after the fix', resolved.value,
    resolved.value ? `${secs(resolved.value.receivedAt - fixedAt)} after the fix (short 1m window, send_resolved: true)` : 'not received');
}

if (!quick) {
  // ====================================================================================
  section('4. Incident B — 20 % of shipments take 1.5 s (latency, warning)');
  {
    const since = Date.now();
    chaos('latencyMs=1500&latencyRate=0.2');
    const fired = await waitFiring('ShipPulseHighLatencyP95', 240_000);
    const p95 = await scalar('namespace:shippulse_ship_latency_seconds:p95_1m');
    const mean = await scalar('namespace:shippulse_ship_latency_seconds:mean_1m');
    check('ShipPulseHighLatencyP95 fires', fired.value, `after ${secs(fired.ms)}; p95 ${p95?.toFixed(2)} s while the mean is only ${mean?.toFixed(2)} s`);
    const chat = await waitDelivered({ receiver: 'team-chat', alertname: 'ShipPulseHighLatencyP95', status: 'firing', since });
    check('…and goes to team chat, not to the pager', chat.value
      && (await delivered({ receiver: 'oncall-pager', alertname: 'ShipPulseHighLatencyP95', since })).length === 0,
      chat.value ? `delivered ${secs(chat.value.receivedAt - since)} after latency began` : 'not delivered');
    check('the naive average-latency alert stays silent (the mean hides the tail)', (await alertState('NaiveHighAverageLatency')) === 'inactive',
      `mean ${mean?.toFixed(2)} s < 0.5 s threshold`);
    const fixedAt = Date.now();
    resetChaos();
    const resolved = await waitDelivered({ receiver: 'team-chat', alertname: 'ShipPulseHighLatencyP95', status: 'resolved', since: fixedAt }, 240_000);
    check('…and resolves after the fix', resolved.value, resolved.value ? `${secs(resolved.value.receivedAt - fixedAt)} after the fix` : 'not received');
  }

  // ====================================================================================
  section('5. Incident C — two Pods crash repeatedly (crash loop, grouped notification)');
  {
    const since = Date.now();
    const victims = appPods().slice(0, 2);
    for (let round = 1; round <= 2; round++) {
      victims.forEach((p) => podPost(p, '/admin/crash'));
      info(`round ${round}: crashed ${victims.join(', ')}`);
      await waitFor(() => {
        const st = kubectlJson('-n shippulse get pods -l app=shippulse').items.filter((p) => victims.includes(p.metadata.name));
        return st.every((p) => p.status.containerStatuses?.[0]?.ready && p.status.containerStatuses[0].restartCount >= round);
      }, { timeoutMs: 120_000, intervalMs: 3000 });
    }
    const fired = await waitFor(async () => {
      const a = (await promAlerts('ShipPulsePodRestarting')).filter((x) => x.state === 'firing');
      return a.length >= 2 ? a : null;
    }, { timeoutMs: 180_000 });
    check('ShipPulsePodRestarting fires once per crashing Pod', fired.value?.length === 2,
      `firing for ${(fired.value || []).map((a) => a.labels.pod).join(', ')}`);
    // The Pods may cross the threshold in different evaluations: the first notification then carries one
    // alert and the group's next update (group_interval 30 s) carries both. Either way: ONE group, not one per Pod.
    const both = await waitFor(async () => (await delivered({ receiver: 'team-chat', alertname: 'ShipPulsePodRestarting', status: 'firing', since }))
      .find((n) => n.alerts.length >= 2), { timeoutMs: 120_000, intervalMs: 3000 });
    const notes = await delivered({ receiver: 'team-chat', alertname: 'ShipPulsePodRestarting', since });
    const groups = new Set(notes.map((n) => n.groupKey));
    check('…grouped by alertname: both Pods travel in one alert group', both.value && groups.size === 1,
      `${notes.length} notification(s), ${groups.size} group, latest carries ${both.value?.alerts.length ?? 0} Pods (group_by: [alertname, namespace])`);
  }

  // ====================================================================================
  section('6. Incident D — ShipPulse scaled to zero (total outage: white-box goes blind)');
  {
    const since = Date.now();
    sh('kubectl -n shippulse scale deploy/shippulse --replicas=0');
    info('scaled deploy/shippulse to 0 replicas');
    const down = await waitFiring('ShipPulseDown', 180_000);
    check('ShipPulseDown fires (absent() on the scrape target)', down.value, `after ${secs(down.ms)}`);
    const page = await waitDelivered({ receiver: 'oncall-pager', alertname: 'ShipPulseDown', status: 'firing', since });
    check('…and pages on-call', page.value, page.value ? `delivered ${secs(page.value.receivedAt - since)} after the outage began` : 'not delivered');
    const synth = await waitFiring('ShipPulseSyntheticProbeFailing', 150_000);
    check('the black-box probe sees the outage too', synth.value, 'synthetic users get no answer');
    const ratio = await promQuery('namespace:shippulse_ship_error_ratio:rate1m');
    check('the white-box error-ratio SLO alert is blind: no samples, no alert', (ratio || []).length === 0 && (await alertState('ShipPulseErrorBudgetFastBurn')) === 'inactive',
      'namespace:shippulse_ship_error_ratio:rate1m returns no data');
    await sleep(40_000);
    const symptoms = (await delivered({ since })).filter((n) => ['oncall-pager', 'team-chat'].includes(n.receiver))
      .flatMap((n) => n.alerts).filter((a) => a.status === 'firing' && a.alertname !== 'ShipPulseDown' && a.alertname !== 'ShipPulsePodRestarting');
    const am = await amAlerts();
    check('ShipPulseDown inhibits the symptom alerts (probe failing)', symptoms.length === 0
      && am.find((a) => a.labels.alertname === 'ShipPulseSyntheticProbeFailing')?.status?.inhibitedBy?.length > 0,
      `${symptoms.length} symptom notifications delivered`);

    const fixedAt = Date.now();
    sh('kubectl -n shippulse scale deploy/shippulse --replicas=3');
    sh('kubectl -n shippulse rollout status deploy/shippulse --timeout=120s');
    const resolved = await waitDelivered({ receiver: 'oncall-pager', alertname: 'ShipPulseDown', status: 'resolved', since: fixedAt }, 180_000);
    check('…and resolves once the Pods are back', resolved.value, resolved.value ? `${secs(resolved.value.receivedAt - fixedAt)} after scaling back up` : 'not received');
  }
}

section('7. The alerting pipeline itself');
{
  const hb = await heartbeat();
  const beats = (await delivered({ receiver: 'deadmans-switch', alertname: 'Watchdog' })).length;
  check('Watchdog heartbeat still arriving after all incidents', hb && !hb.stale, `${beats} heartbeats received, last ${hb?.ageSeconds} s ago`);
  const sinkTotal = await scalar('sum(alertsink_notifications_total)');
  info(`alert-sink has recorded ${sinkTotal} notifications in total (all receivers); error ratio now ${pct(await scalar('namespace:shippulse_ship_error_ratio:rate1m'))}`);
}

summary();
