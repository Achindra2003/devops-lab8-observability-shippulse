// Shared helpers for the validation suites: PASS/FAIL checks, Prometheus / Alertmanager / Grafana /
// alert-sink clients, waiting, and chaos injection into every ShipPulse Pod.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { pinKubeconfig } from './kube.js';

pinKubeconfig();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sh = (cmd, opts = {}) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
export const trySh = (cmd) => { try { return sh(cmd); } catch { return null; } };
export const secs = (ms) => `${(ms / 1000).toFixed(0)} s`;
export const pct = (v) => (v == null || Number.isNaN(v) ? 'n/a' : `${(v * 100).toFixed(1)} %`);

export const URL = {
  app: 'http://localhost:8090',
  prom: 'http://localhost:9090',
  am: 'http://localhost:9094',
  grafana: 'http://localhost:3000',
  sink: 'http://localhost:9096',
};

// ---------- check collector ----------
const results = [];
export function header(title) {
  console.log(`\n${'='.repeat(78)}\n ${title}\n ShipPulse — DevOps Lab 8 — Achindra Sharma (2547105)\n${'='.repeat(78)}`);
}
export function section(title) { console.log(`\n--- ${title}`); }
export function info(msg) { console.log(`    ${msg}`); }
export function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return !!ok;
}
export function summary() {
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${'-'.repeat(78)}\nRESULT: ${passed}/${results.length} checks passed`);
  process.exit(passed === results.length ? 0 : 1);
}

// ---------- HTTP ----------
export async function getJson(url, { timeoutMs = 8000, headers } = {}) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store', headers });
    return res.ok ? await res.json() : null;
  } catch { return null; }
}

/** Poll fn() until it returns something truthy; resolves to { value, ms } or { value: null, ms } on timeout. */
export async function waitFor(fn, { timeoutMs = 300_000, intervalMs = 5000 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return { value, ms: Date.now() - start };
    await sleep(intervalMs);
  }
  return { value: null, ms: Date.now() - start };
}

// ---------- Prometheus ----------
export async function promQuery(q) {
  const body = await getJson(`${URL.prom}/api/v1/query?query=${encodeURIComponent(q)}`);
  return body?.status === 'success' ? body.data.result : null;
}
export async function scalar(q) {
  const r = await promQuery(q);
  return r?.length ? Number(r[0].value[1]) : null;
}
export async function promRange(q, startMs, endMs, step = 5) {
  const u = `${URL.prom}/api/v1/query_range?query=${encodeURIComponent(q)}&start=${startMs / 1000}&end=${endMs / 1000}&step=${step}`;
  const body = await getJson(u, { timeoutMs: 20_000 });
  return body?.status === 'success' ? body.data.result : [];
}
export async function promAlerts(alertname) {
  const body = await getJson(`${URL.prom}/api/v1/alerts`);
  return (body?.data?.alerts || []).filter((a) => !alertname || a.labels.alertname === alertname);
}
/** 'firing' | 'pending' | 'inactive' (aggregated over all instances of the alert). */
export async function alertState(alertname) {
  const states = (await promAlerts(alertname)).map((a) => a.state);
  return states.includes('firing') ? 'firing' : states.includes('pending') ? 'pending' : 'inactive';
}
/** Wait until every scrape of `job` has happened after now (so counters include what we just did). */
export const waitScrapes = () => sleep(35_000);

// ---------- Alertmanager ----------
export const amAlerts = async () => (await getJson(`${URL.am}/api/v2/alerts`)) || [];
export const amStatus = () => getJson(`${URL.am}/api/v2/status`);

// ---------- alert-sink ----------
export async function delivered({ receiver, alertname, since, status } = {}) {
  const qs = new URLSearchParams(Object.entries({ receiver, since }).filter(([, v]) => v != null));
  const list = (await getJson(`${URL.sink}/api/notifications?${qs}`)) || [];
  return list
    .map((n) => ({ ...n, alerts: n.alerts.filter((a) => (!alertname || a.alertname === alertname) && (!status || a.status === status)) }))
    .filter((n) => n.alerts.length);
}
export const heartbeat = () => getJson(`${URL.sink}/api/heartbeat`);

// ---------- Grafana ----------
const grafanaAuth = () => {
  const m = fs.readFileSync('.env', 'utf8').match(/^GRAFANA_ADMIN_PASSWORD=(.*)$/m);
  return 'Basic ' + Buffer.from(`admin:${m[1].trim()}`).toString('base64');
};
export const grafana = (path) => getJson(`${URL.grafana}${path}`, { headers: { Authorization: grafanaAuth() } });

// ---------- Kubernetes + chaos ----------
export const appPods = () => sh('kubectl -n shippulse get pods -l app=shippulse --field-selector=status.phase=Running -o jsonpath={.items[*].metadata.name}')
  .split(/\s+/).filter(Boolean);

/** Call a ShipPulse admin endpoint inside the Pod (busybox wget, POST). */
export const podPost = (pod, path) => trySh(`kubectl -n shippulse exec ${pod} -c app -- wget -qO- --post-data= "http://127.0.0.1:3000${path}"`);

/** Same chaos on every running ShipPulse Pod. */
export function chaos(params) {
  const pods = appPods();
  const answers = pods.map((p) => podPost(p, `/admin/chaos?${params}`));
  return { pods: pods.length, applied: answers.filter(Boolean).length };
}
export const resetChaos = () => chaos('errorRate=0&latencyMs=0&latencyRate=0');

export function kubectlJson(cmd) {
  return JSON.parse(sh(`kubectl ${cmd} -o json`));
}
