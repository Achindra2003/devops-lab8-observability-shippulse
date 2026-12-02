// Read-only views of the live monitoring system, as plain tables (for the demo and the evidence).
//   node scripts/inspect.js targets | rules | alerts | slo | sink
import { URL, getJson, scalar, pct } from './lib.js';

const pad = (s, n) => String(s ?? '').padEnd(n);
const what = process.argv[2] || 'slo';

if (what === 'targets') {
  const t = (await getJson(`${URL.prom}/api/v1/targets?state=active`)).data.activeTargets;
  console.log(pad('JOB', 22) + pad('POD / INSTANCE', 52) + pad('HEALTH', 8) + 'LAST SCRAPE');
  for (const x of t.sort((a, b) => a.labels.job.localeCompare(b.labels.job))) {
    console.log(pad(x.labels.job, 22) + pad(x.labels.pod || x.labels.instance, 52) + pad(x.health, 8) + `${(x.lastScrapeDuration * 1000).toFixed(1)} ms`);
  }
  console.log(`${t.length} targets, ${t.filter((x) => x.health === 'up').length} up`);
}

if (what === 'rules') {
  const groups = (await getJson(`${URL.prom}/api/v1/rules`)).data.groups.filter((g) => g.name.startsWith('shippulse.'));
  for (const g of groups) {
    console.log(`\n${g.name} (every ${g.interval}s, last evaluation ${(g.evaluationTime * 1000).toFixed(1)} ms)`);
    for (const r of g.rules) {
      const name = r.type === 'alerting' ? `ALERT  ${r.name}` : `RECORD ${r.name}`;
      console.log(`  ${pad(name, 62)} ${pad(r.health, 4)} ${r.type === 'alerting' ? `${r.state}${r.labels?.severity ? ` (${r.labels.severity})` : ''}` : ''}`);
    }
  }
}

if (what === 'alerts') {
  const prom = (await getJson(`${URL.prom}/api/v1/alerts`)).data.alerts;
  const am = (await getJson(`${URL.am}/api/v2/alerts`)) || [];
  console.log(pad('ALERT', 34) + pad('PROMETHEUS', 12) + pad('ALERTMANAGER', 26) + 'SEVERITY');
  for (const a of prom) {
    const m = am.find((x) => x.fingerprint && x.labels.alertname === a.labels.alertname && x.labels.pod === a.labels.pod);
    const amState = m ? (m.status.inhibitedBy?.length ? 'suppressed (inhibited)' : m.status.silencedBy?.length ? 'suppressed (silenced)' : m.status.state) : '-';
    console.log(pad(a.labels.alertname + (a.labels.pod ? ` ${a.labels.pod.slice(-5)}` : ''), 34) + pad(a.state, 12) + pad(amState, 26) + (a.labels.severity || ''));
  }
}

if (what === 'slo') {
  const v = async (q) => scalar(`${q}{namespace="shippulse"}`);
  console.log(`SLO: 99 % of POST /api/ship succeed (30-minute lab window)`);
  console.log(`  availability (30m)     ${pct(1 - await v('namespace:shippulse_ship_error_ratio:rate30m'))}`);
  console.log(`  error budget left      ${pct(await v('namespace:shippulse_ship_error_budget_remaining:30m'))}`);
  console.log(`  burn rate 1m/5m/30m    ${(await Promise.all(['1m', '5m', '30m'].map((w) => v(`namespace:shippulse_ship_burn_rate:${w}`)))).map((x) => x?.toFixed(2)).join(' / ')}`);
  console.log(`  latency p50/p95/p99    ${(await Promise.all(['p50', 'p95', 'p99'].map((q) => v(`namespace:shippulse_ship_latency_seconds:${q}_1m`)))).map((x) => `${(x * 1000).toFixed(0)} ms`).join(' / ')}`);
  console.log(`  shipments / s          ${(await v('namespace:shippulse_ship_requests:rate1m'))?.toFixed(2)}`);
  console.log(`  synthetic success      ${pct(1 - await v('namespace:shippulse_synthetic_failure_ratio:rate1m'))}`);
}

if (what === 'sink') {
  const list = (await getJson(`${URL.sink}/api/notifications`)) || [];
  const counts = {};
  for (const n of list) for (const a of n.alerts) {
    const k = `${pad(n.receiver, 16)} ${pad(a.alertname, 32)} ${a.status}`;
    counts[k] = (counts[k] || 0) + 1;
  }
  console.log(`${pad('RECEIVER', 16)} ${pad('ALERT', 32)} STATUS      COUNT`);
  for (const [k, c] of Object.entries(counts).sort()) console.log(`${pad(k, 62)}${c}`);
  const hb = await getJson(`${URL.sink}/api/heartbeat`);
  console.log(`dead man's switch: last Watchdog heartbeat ${hb.ageSeconds} s ago (${hb.stale ? 'STALE' : 'healthy'})`);
}
