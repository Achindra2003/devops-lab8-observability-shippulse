// Naive alerting vs the ShipPulse design, measured on the live cluster (about 20 minutes).
// The naive alerts (monitoring/rules/naive.rules.yml) run in shadow mode next to the real ones and
// deliver to their own receiver, so both designs see exactly the same incidents.
//
//   1. Short error blips:          raw threshold without for:   vs  multi-window burn rate
//   2. Slow tail:                  average latency              vs  p95
//   3. One outage, many alerts:    every alert notifies         vs  routing + inhibition
//   4. The alerting path breaks:   silence looks like health    vs  dead man's switch
import {
  header, section, info, check, summary, sleep, sh, secs, pct, waitFor,
  scalar, promRange, alertState, delivered, heartbeat, chaos, resetChaos, promAlerts,
} from './lib.js';

header('npm run compare:naive: naive alerting vs SLO burn-rate alerting, routing, inhibition and a dead man\'s switch');

const humanNotifications = async (since) => [...await delivered({ receiver: 'oncall-pager', since }), ...await delivered({ receiver: 'team-chat', since })];
const firingEdges = (series) => series.reduce((n, s) => {
  let edges = 0;
  let prev = 0;
  for (const [t] of s.values) { if (Number(t) - prev > 10) edges++; prev = Number(t); }   // a gap > 2 steps = a new episode
  return n + edges;
}, 0);

// ======================================================================================
section('Experiment 1 — four 20-second error blips (50 % of shipments fail), 70 s apart');
{
  resetChaos();
  const since = Date.now();
  for (let i = 1; i <= 4; i++) {
    chaos('errorRate=0.5');
    await sleep(20_000);
    resetChaos();
    info(`blip ${i}/4 done`);
    await sleep(70_000);
  }
  await sleep(45_000);
  const end = Date.now();
  const naive = await delivered({ receiver: 'naive-inbox', alertname: 'NaiveHighErrorRate', since });
  const naiveFiring = naive.filter((n) => n.alerts.some((a) => a.status === 'firing')).length;
  const naiveResolved = naive.filter((n) => n.alerts.some((a) => a.status === 'resolved')).length;
  const episodes = firingEdges(await promRange('ALERTS{alertname="NaiveHighErrorRate", alertstate="firing"}', since, end));
  const peakBurn = (await promRange('namespace:shippulse_ship_burn_rate:5m', since, end, 15))[0]?.values.reduce((m, [, v]) => Math.max(m, Number(v)), 0);
  const prod = (await humanNotifications(since)).filter((n) => n.alerts.some((a) => a.status === 'firing' && a.alertname.startsWith('ShipPulseErrorBudget')));
  const pages = prod.filter((n) => n.receiver === 'oncall-pager');
  info(`naive:      fired ${episodes} times in Prometheus -> ${naiveFiring} "firing" + ${naiveResolved} "resolved" notifications`);
  info(`burn rate:  peak 5m burn ${peakBurn?.toFixed(1)}x (page at 14.4x) -> ${pages.length} pages, ${prod.length - pages.length} team-chat tickets`);
  check('the naive threshold flaps: it fires on every blip', episodes >= 4 && naiveFiring >= 4, `${episodes} episodes, ${naiveFiring + naiveResolved} notifications in ${secs(end - since)}`);
  // ~11 % of shipments failed over these minutes, so a slow-burn ticket is correct; a page is not.
  check('the burn-rate alerts never page for the blips (at most one slow-burn ticket)', pages.length === 0 && prod.length <= 1,
    `peak burn ${peakBurn?.toFixed(1)}x < 14.4x, ${pages.length} pages, ${prod.length} ticket`);
}

// ======================================================================================
section('Experiment 2 — 15 % of shipments take 1.5 s');
{
  chaos('latencyMs=1500&latencyRate=0.15');
  await sleep(120_000);
  const [mean, p50, p95, p99] = await Promise.all(['mean', 'p50', 'p95', 'p99'].map((q) => scalar(`namespace:shippulse_ship_latency_seconds:${q}_1m`)));
  const p95Alert = (await waitFor(async () => ((await alertState('ShipPulseHighLatencyP95')) === 'firing' ? 'firing' : null), { timeoutMs: 120_000 })).value || await alertState('ShipPulseHighLatencyP95');
  const naiveAlert = await alertState('NaiveHighAverageLatency');
  info(`mean ${mean?.toFixed(3)} s · p50 ${p50?.toFixed(3)} s · p95 ${p95?.toFixed(3)} s · p99 ${p99?.toFixed(3)} s`);
  check('the average hides the tail: mean stays under the 500 ms threshold, the naive alert is silent',
    mean < 0.5 && naiveAlert === 'inactive', `mean ${mean?.toFixed(3)} s, NaiveHighAverageLatency ${naiveAlert}`);
  check('the percentile sees it: p95 alert fires', p95 > 0.5 && p95Alert === 'firing',
    `1 in ${Math.round(1 / 0.15)} users waits ${p99?.toFixed(2)} s, ShipPulseHighLatencyP95 ${p95Alert}`);
  resetChaos();
}

// ======================================================================================
section('Experiment 3 — all shipments fail for several minutes: how many notifications reach a human?');
{
  await sleep(60_000);
  const since = Date.now();
  chaos('errorRate=1');
  await waitFor(async () => (await alertState('ShipPulseErrorBudgetSlowBurn')) === 'firing', { timeoutMs: 480_000 });
  await sleep(45_000);
  const firing = [...new Set((await promAlerts()).filter((a) => a.state === 'firing' && a.labels.service === 'shippulse').map((a) => a.labels.alertname))];
  const naiveWouldSend = (await delivered({ receiver: 'naive-inbox', since })).length;
  const toHumans = (await humanNotifications(since)).filter((n) => n.alerts.some((a) => a.status === 'firing'));   // a resolved from experiment 2 is not a page
  const names = [...new Set(toHumans.flatMap((n) => n.alerts.map((a) => a.alertname)))];
  info(`firing in Prometheus (${firing.length}): ${firing.join(', ')}`);
  info(`delivered to a human (${toHumans.length}): ${names.join(', ')} -> receiver ${[...new Set(toHumans.map((n) => n.receiver))].join(', ')}`);
  check('one outage fires several alerts in Prometheus', firing.length >= 4, `${firing.length} alerts`);
  check('routing + inhibition deliver exactly one page for it', toHumans.length === 1 && names[0] === 'ShipPulseErrorBudgetFastBurn',
    `${firing.length} alerts -> ${toHumans.length} notification (inhibited: slow burn, synthetic probe; naive in shadow mode)`);
  info(`without the routing tree every firing alert would notify; the naive inbox alone received ${naiveWouldSend} notification(s)`);
  resetChaos();
}

// ======================================================================================
section('Experiment 4 — Alertmanager goes down during an outage');
{
  const am = sh('kubectl -n monitoring get alertmanager -o jsonpath={.items[0].metadata.name}');
  await waitFor(async () => (await alertState('ShipPulseErrorBudgetFastBurn')) === 'inactive', { timeoutMs: 300_000 });
  const since = Date.now();
  sh(`kubectl -n monitoring patch alertmanager ${am} --type merge -p "{\\"spec\\":{\\"replicas\\":0}}"`);
  info(`Alertmanager "${am}" scaled to 0; injecting errorRate=1`);
  chaos('errorRate=1');
  const fired = await waitFor(async () => (await alertState('ShipPulseErrorBudgetFastBurn')) === 'firing', { timeoutMs: 300_000 });
  const stale = await waitFor(async () => ((await heartbeat())?.stale ? await heartbeat() : null), { timeoutMs: 240_000 });
  const pages = await delivered({ receiver: 'oncall-pager', since });
  check('without a dead man\'s switch the outage is silent: Prometheus fires, nobody is paged',
    fired.value && pages.length === 0, `FastBurn firing after ${secs(fired.ms)}, ${pages.length} pages delivered`);
  check('the dead man\'s switch notices: Watchdog heartbeats stop and alert-sink flags them as stale',
    stale.value?.stale, `heartbeat age ${stale.value?.ageSeconds} s (stale after 120 s)`);

  const restoredAt = Date.now();
  sh(`kubectl -n monitoring patch alertmanager ${am} --type merge -p "{\\"spec\\":{\\"replicas\\":1}}"`);
  info('Alertmanager restored');
  const page = await waitFor(async () => (await delivered({ receiver: 'oncall-pager', alertname: 'ShipPulseErrorBudgetFastBurn', status: 'firing', since: restoredAt }))[0], { timeoutMs: 240_000, intervalMs: 3000 });
  const fresh = await waitFor(async () => { const h = await heartbeat(); return h && !h.stale ? h : null; }, { timeoutMs: 180_000 });
  check('after the restore the delayed page arrives and heartbeats resume', page.value && fresh.value,
    page.value ? `page ${secs(page.value.receivedAt - restoredAt)} after the restore; heartbeat ${fresh.value?.ageSeconds} s ago` : 'no page');
  resetChaos();
  info(`chaos reset; error ratio now ${pct(await scalar('namespace:shippulse_ship_error_ratio:rate1m'))}`);
}

summary();
