/**
 * alert-sink: the "phone" Alertmanager rings. A webhook receiver that records every notification,
 * so the lab can prove an alert was not only firing in Prometheus but actually delivered,
 * to the right receiver, once, and resolved again.
 *
 *   POST /hook/<receiver>        Alertmanager webhook (payload version 4)
 *   GET  /api/notifications      ?receiver=&alertname=&since=<epoch ms>
 *   GET  /api/heartbeat          age of the last Watchdog notification (dead man's switch)
 *   GET  /metrics                notifications delivered, per receiver
 *   GET  /                       human-readable inbox
 *
 * Notifications are kept in memory (last 5000): a restart empties the inbox.
 * MCA Trimester 5 - DevOps Lab 8 — Achindra Sharma (2547105)
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { Registry, CONTENT_TYPE } from './metrics.js';

const PORT = parseInt(process.env.SINK_PORT || '9095', 10);   // not PORT: the image sets PORT=3000 for the app
const HEARTBEAT_RECEIVER = 'deadmans-switch';
const HEARTBEAT_STALE_SECONDS = Number(process.env.HEARTBEAT_STALE_SECONDS || 120);
const MAX_BODY = 1_000_000;

export const inbox = [];
export const metrics = new Registry();
const notifications = metrics.counter('alertsink_notifications_total', 'Webhook notifications received, by receiver and status.', ['receiver', 'status']);
const alertsSeen = metrics.counter('alertsink_alerts_total', 'Alerts carried by received notifications.', ['receiver', 'alertname', 'status']);
const lastSeen = metrics.gauge('alertsink_last_notification_timestamp_seconds', 'Unix time of the last notification, by receiver.', ['receiver']);

export function record(receiver, payload, now = Date.now()) {
  if (!payload || !Array.isArray(payload.alerts)) throw new Error('not an Alertmanager webhook payload');
  const entry = {
    receivedAt: now,
    receiver,
    status: payload.status,
    groupKey: payload.groupKey,
    alerts: payload.alerts.map((a) => ({
      alertname: a.labels?.alertname,
      status: a.status,
      severity: a.labels?.severity,
      namespace: a.labels?.namespace,
      summary: a.annotations?.summary,
      startsAt: a.startsAt,
      endsAt: a.endsAt,
      fingerprint: a.fingerprint,
    })),
  };
  inbox.push(entry);
  if (inbox.length > 5000) inbox.shift();
  notifications.inc({ receiver, status: entry.status });
  for (const a of entry.alerts) alertsSeen.inc({ receiver, alertname: a.alertname ?? '', status: a.status ?? '' });
  lastSeen.set({ receiver }, Math.round(now / 1000));
  return entry;
}

export function query({ receiver, alertname, since } = {}) {
  return inbox.filter((n) => (!receiver || n.receiver === receiver)
    && (!since || n.receivedAt >= Number(since))
    && (!alertname || n.alerts.some((a) => a.alertname === alertname)));
}

export function heartbeat(now = Date.now()) {
  const last = query({ receiver: HEARTBEAT_RECEIVER }).at(-1);
  const ageSeconds = last ? Math.round((now - last.receivedAt) / 1000) : null;
  return { receiver: HEARTBEAT_RECEIVER, lastAt: last ? new Date(last.receivedAt).toISOString() : null, ageSeconds,
    stale: ageSeconds === null || ageSeconds > HEARTBEAT_STALE_SECONDS };
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function page() {
  const hb = heartbeat();
  const rows = inbox.slice(-60).reverse().filter((n) => n.receiver !== HEARTBEAT_RECEIVER).map((n) => n.alerts.map((a) => `
    <tr class="${esc(a.status)}"><td>${new Date(n.receivedAt).toISOString().slice(11, 19)}</td><td>${esc(n.receiver)}</td>
    <td>${esc(a.status)}</td><td>${esc(a.alertname)}</td><td>${esc(a.severity)}</td><td>${esc(a.summary)}</td></tr>`).join('')).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="5">
<title>alert-sink — ShipPulse</title><style>
body{font:14px/1.4 "Segoe UI",system-ui,sans-serif;background:#0d1117;color:#e6edf3;margin:24px}h1{font-size:22px;margin:0}
p{color:#8b949e}table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #30363d;padding:6px 8px;text-align:left}
th{color:#8b949e;font-weight:600}.firing td:nth-child(3){color:#f85149;font-weight:600}.resolved td:nth-child(3){color:#3fb950}
.hb{display:inline-block;padding:2px 10px;border-radius:999px;border:1px solid ${hb.stale ? '#f85149' : '#3fb950'};color:${hb.stale ? '#f85149' : '#3fb950'}}
</style></head><body><h1>alert-sink — notifications delivered by Alertmanager</h1>
<p>ShipPulse · DevOps Lab 8 · Achindra Sharma (2547105) · ${inbox.length} notifications received ·
dead man's switch: <span class="hb">${hb.stale ? 'STALE' : `heartbeat ${hb.ageSeconds}s ago`}</span></p>
<table><tr><th>time (UTC)</th><th>receiver</th><th>status</th><th>alert</th><th>severity</th><th>summary</th></tr>${rows}</table></body></html>`;
}

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const hook = url.pathname.match(/^\/hook\/([a-z0-9-]+)$/);
  if (hook && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > MAX_BODY) req.destroy(); });
    req.on('end', () => {
      try { record(hook[1], JSON.parse(body)); json(res, 200, { status: 'recorded' }); }
      catch (e) { json(res, 400, { error: e.message }); }
    });
    return;
  }
  if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
  if (url.pathname === '/healthz') return json(res, 200, { status: 'ok' });
  if (url.pathname === '/api/notifications') return json(res, 200, query(Object.fromEntries(url.searchParams)));
  if (url.pathname === '/api/heartbeat') return json(res, 200, heartbeat());
  if (url.pathname === '/metrics') {
    res.writeHead(200, { 'Content-Type': CONTENT_TYPE });
    return res.end(metrics.render());
  }
  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page());
  }
  json(res, 404, { error: 'not found' });
});

export default server;

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  server.listen(PORT, () => console.log(`alert-sink on :${PORT}`));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
