/**
 * ShipPulse — a tiny shipping service, now observable (zero dependencies)
 * MCA Trimester 5 - DevOps Lab 8 (builds on the Lab 7 CI/CD service)
 * Author: Achindra Sharma (2547105) — 4MCA A
 *
 * Lab 7 made every build report which commit it is (/version). Lab 8 makes the running service
 * report how it is doing: /metrics exposes RED metrics (Rate, Errors, Duration) per route,
 * a business counter, process and event-loop health, and the chaos currently injected.
 * Prometheus scrapes it, recording rules turn it into an SLO, Alertmanager routes the alerts
 * and Grafana draws it.
 *
 * Chaos (only when CHAOS_ENABLED=1): POST /admin/chaos?errorRate=0.5&latencyMs=800&latencyRate=0.2
 * makes POST /api/ship fail or slow down on this Pod, so alerts can be triggered on purpose.
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Registry, CONTENT_TYPE } from './metrics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = parseInt(process.env.PORT || '3000', 10);
const startedAt = Date.now();

export const student = { name: 'Achindra Sharma', regNo: '2547105', class: '4MCA A' };

// Build stamp: baked into the image as ENV by `docker build --build-arg ...`.
export function buildInfo(env = process.env) {
  return {
    version: env.APP_VERSION || '0.0.0-dev',
    commit: env.GIT_SHA || 'unknown',
    buildNumber: env.BUILD_NUMBER || null,
    builtBy: env.BUILT_BY || 'local',
    builtAt: env.BUILD_TIME || null,
  };
}

export function runtimeInfo(env = process.env) {
  return {
    environment: env.DEPLOY_ENV || 'local',
    platform: env.RENDER ? 'render' : env.KUBERNETES_SERVICE_HOST ? 'kubernetes' : 'local',
    instance: env.POD_NAME || env.RENDER_INSTANCE_ID || os.hostname(),
    node: env.NODE_NAME || null,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
  };
}

const ready = () => process.env.FAIL_READINESS !== '1';
const chaosEnabled = () => process.env.CHAOS_ENABLED === '1';

// ---------- chaos state (per Pod) ----------
export const chaos = { errorRate: 0, latencyMs: 0, latencyRate: 0 };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export function setChaos(params) {
  const num = (k) => (params.has(k) ? Number(params.get(k)) : undefined);
  const next = { errorRate: num('errorRate'), latencyMs: num('latencyMs'), latencyRate: num('latencyRate') };
  for (const [k, v] of Object.entries(next)) {
    if (v !== undefined && !Number.isFinite(v)) throw new Error(`${k} must be a number`);
  }
  if (next.errorRate !== undefined) chaos.errorRate = clamp(next.errorRate, 0, 1);
  if (next.latencyMs !== undefined) chaos.latencyMs = clamp(Math.round(next.latencyMs), 0, 10_000);
  // latencyMs without latencyRate means "slow every request"
  if (next.latencyRate !== undefined) chaos.latencyRate = clamp(next.latencyRate, 0, 1);
  else if (next.latencyMs !== undefined) chaos.latencyRate = chaos.latencyMs ? 1 : 0;
  return { ...chaos };
}
export const resetChaos = () => Object.assign(chaos, { errorRate: 0, latencyMs: 0, latencyRate: 0 });

// ---------- metrics ----------
export const metrics = new Registry();

// Fixed set of route labels: raw URLs as labels would create one time series per distinct URL
// (unbounded cardinality), which is the most common way to take down a Prometheus server.
const ROUTES = new Set(['/', '/healthz', '/readyz', '/version', '/metrics', '/api/info', '/api/ship', '/admin/chaos', '/admin/crash']);
export const routeLabel = (url) => (ROUTES.has(url) ? url : /\.(css|js|html|ico)$/.test(url) ? 'static' : 'other');

const httpRequests = metrics.counter('shippulse_http_requests_total', 'HTTP requests handled, by route, method and status code.', ['route', 'method', 'code']);
const httpDuration = metrics.histogram('shippulse_http_request_duration_seconds', 'HTTP request latency in seconds, by route.', ['route', 'method'],
  [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]);
const inflight = metrics.gauge('shippulse_http_requests_in_flight', 'HTTP requests currently being served.');
const shipments = metrics.counter('shippulse_shipments_total', 'Shipments processed by POST /api/ship, by result.', ['result']);

const b = buildInfo();
metrics.gauge('shippulse_build_info', 'Build stamp of the running image (value is always 1).', ['version', 'commit', 'built_by', 'build_number'])
  .set({ version: b.version, commit: b.commit, built_by: b.builtBy, build_number: b.buildNumber ?? '' }, 1);
metrics.gauge('shippulse_chaos_error_ratio', 'Fraction of POST /api/ship requests deliberately failed (chaos).', [], (g) => g.set(chaos.errorRate));
metrics.gauge('shippulse_chaos_latency_seconds', 'Extra latency deliberately added to slowed requests (chaos).', [], (g) => g.set(chaos.latencyMs / 1000));
metrics.gauge('shippulse_chaos_latency_ratio', 'Fraction of POST /api/ship requests deliberately slowed (chaos).', [], (g) => g.set(chaos.latencyRate));

const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
metrics.gauge('nodejs_eventloop_lag_p99_seconds', 'p99 event-loop delay since the previous scrape.', [], (g) => {
  g.set(loop.count ? loop.percentile(99) / 1e9 : 0);
  loop.reset();
});
metrics.counter('process_cpu_seconds_total', 'Total user and system CPU time spent in seconds.', [], (c) => {
  const u = process.cpuUsage();
  c.setTotal({}, (u.user + u.system) / 1e6);
});
metrics.gauge('process_resident_memory_bytes', 'Resident memory size in bytes.', [], (g) => g.set(process.memoryUsage.rss()));
metrics.gauge('process_start_time_seconds', 'Start time of the process since unix epoch in seconds.').set(Math.round(startedAt / 1000));

// ---------- HTTP ----------
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };

function serveStatic(req, res) {
  const rel = req.url === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return json(res, 404, { error: 'not found' });
  fs.readFile(file, (err, data) => {
    if (err) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The service's one business operation; the SLO is defined on it.
async function ship(res) {
  let delay = 5 + Math.random() * 35;                               // normal work: 5-40 ms
  if (chaos.latencyMs && Math.random() < chaos.latencyRate) delay += chaos.latencyMs;
  await sleep(delay);
  if (Math.random() < chaos.errorRate) {
    shipments.inc({ result: 'failed' });
    return json(res, 500, { error: 'carrier API timeout (injected by chaos)' });
  }
  shipments.inc({ result: 'ok' });
  json(res, 201, { id: crypto.randomUUID(), etaDays: 1 + Math.floor(Math.random() * 5) });
}

function handle(req, res, url) {
  const m = req.method;
  if (url === '/api/ship') return m === 'POST' ? ship(res) : json(res, 405, { error: 'use POST' });
  if (url.startsWith('/admin/')) {
    if (!chaosEnabled()) return json(res, 404, { error: 'not found' });
    if (url === '/admin/chaos' && m === 'GET') return json(res, 200, chaos);
    if (url === '/admin/chaos' && m === 'POST') {
      try { return json(res, 200, setChaos(new URL(req.url, 'http://x').searchParams)); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (url === '/admin/chaos' && m === 'DELETE') { resetChaos(); return json(res, 200, chaos); }
    if (url === '/admin/crash' && m === 'POST') {
      json(res, 202, { status: 'crashing' });
      setTimeout(() => process.exit(1), 100);                        // simulates an unhandled fatal error
      return;
    }
    return json(res, 405, { error: 'method not allowed' });
  }
  if (m !== 'GET' && m !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
  if (url === '/healthz') return json(res, 200, { status: 'ok' });
  if (url === '/readyz') return ready() ? json(res, 200, { status: 'ready' }) : json(res, 503, { status: 'not ready' });
  if (url === '/version') return json(res, 200, buildInfo());
  if (url === '/metrics') {
    res.writeHead(200, { 'Content-Type': CONTENT_TYPE, 'Cache-Control': 'no-store' });
    return res.end(metrics.render());
  }
  if (url === '/api/info') {
    return json(res, 200, { student, build: buildInfo(), runtime: runtimeInfo(), ready: ready(), chaos: chaosEnabled() ? chaos : null });
  }
  return serveStatic(req, res);
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const route = routeLabel(url);
  const start = process.hrtime.bigint();
  inflight.inc();
  res.on('close', () => {
    inflight.dec();
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    httpRequests.inc({ route, method: req.method, code: String(res.statusCode) });
    httpDuration.observe({ route, method: req.method }, seconds);
  });
  handle(req, res, url);
});

export default server;

// Start only when run directly (tests import the server without listening on PORT).
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  server.listen(PORT, () => console.log(`ShipPulse ${b.version} (${b.commit}) on :${PORT}, chaos ${chaosEnabled() ? 'enabled' : 'disabled'}`));
  const stop = (sig) => {
    console.log(`${sig} received, closing server`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
