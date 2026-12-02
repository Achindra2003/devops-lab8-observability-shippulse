/**
 * ShipPulse synthetic users: steady traffic, so rates, ratios and percentiles always have data,
 * and a BLACK-BOX view of the service. The app's own /metrics (white-box) vanish when the app is
 * down; these keep reporting what a user experiences — including "no answer at all".
 *
 * Runs in-cluster from the same image: `node loadgen.js` (TARGET, RPS, METRICS_PORT from the environment).
 * MCA Trimester 5 - DevOps Lab 8 — Achindra Sharma (2547105)
 */
import http from 'node:http';
import { Registry, CONTENT_TYPE } from './metrics.js';

const TARGET = process.env.TARGET || 'http://localhost:3000';
const RPS = Math.max(1, Number(process.env.RPS || 10));
const PORT = parseInt(process.env.METRICS_PORT || '9000', 10);   // not PORT: the image sets PORT=3000 for the app

const metrics = new Registry();
const requests = metrics.counter('shippulse_synthetic_requests_total',
  'Synthetic user requests, by route and result (ok, error = HTTP 5xx, unreachable = no answer).', ['route', 'result']);
const duration = metrics.histogram('shippulse_synthetic_request_duration_seconds',
  'Latency seen by the synthetic users, including the network.', ['route'], [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]);
metrics.gauge('shippulse_synthetic_target_rps', 'Requests per second the synthetic users send.').set(RPS);

const window = { ok: 0, error: 0, unreachable: 0 };

async function one() {
  const ship = Math.random() < 0.85;                 // 85 % business calls, 15 % page loads
  const route = ship ? '/api/ship' : '/api/info';
  const start = process.hrtime.bigint();
  let result;
  try {
    const res = await fetch(TARGET + route, { method: ship ? 'POST' : 'GET', signal: AbortSignal.timeout(10_000) });
    await res.arrayBuffer();
    result = res.status < 500 ? 'ok' : 'error';
  } catch {
    result = 'unreachable';
  }
  requests.inc({ route, result });
  duration.observe({ route }, Number(process.hrtime.bigint() - start) / 1e9);
  window[result]++;
}

setInterval(one, 1000 / RPS);
setInterval(() => {
  console.log(`${new Date().toISOString()} last 30s: ${window.ok} ok, ${window.error} 5xx, ${window.unreachable} unreachable`);
  Object.assign(window, { ok: 0, error: 0, unreachable: 0 });
}, 30_000);

http.createServer((req, res) => {
  if (req.url === '/metrics') {
    res.writeHead(200, { 'Content-Type': CONTENT_TYPE });
    return res.end(metrics.render());
  }
  res.writeHead(req.url === '/healthz' ? 200 : 404, { 'Content-Type': 'text/plain' });
  res.end(req.url === '/healthz' ? 'ok' : 'not found');
}).listen(PORT, () => console.log(`loadgen: ${RPS} req/s -> ${TARGET}, metrics on :${PORT}`));

process.on('SIGTERM', () => process.exit(0));
