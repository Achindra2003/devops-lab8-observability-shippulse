import test from 'node:test';
import assert from 'node:assert/strict';

const { default: server, inbox, heartbeat } = await import('../alert-sink.js');

const payload = (status, alertname, severity = 'critical') => ({
  version: '4', status, receiver: 'x', groupKey: '{}:{alertname="' + alertname + '"}',
  alerts: [{ status, labels: { alertname, severity, namespace: 'shippulse' }, annotations: { summary: 's' },
    startsAt: '2026-12-02T10:00:00Z', endsAt: '0001-01-01T00:00:00Z', fingerprint: 'abc' }],
});

test('alert-sink records webhook notifications and answers queries', async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body) => fetch(base + p, { method: 'POST', body: JSON.stringify(body) });
  try {
    assert.equal(heartbeat().stale, true, 'no heartbeat yet means stale');
    assert.equal((await post('/hook/oncall-pager', payload('firing', 'ShipPulseDown'))).status, 200);
    assert.equal((await post('/hook/oncall-pager', payload('resolved', 'ShipPulseDown'))).status, 200);
    assert.equal((await post('/hook/deadmans-switch', payload('firing', 'Watchdog', 'none'))).status, 200);
    assert.equal((await post('/hook/oncall-pager', { not: 'alertmanager' })).status, 400);
    assert.equal((await post('/hook/../etc', payload('firing', 'x'))).status, 405);

    const pager = await (await fetch(`${base}/api/notifications?receiver=oncall-pager`)).json();
    assert.deepEqual(pager.map((n) => n.status), ['firing', 'resolved']);
    assert.equal(pager[0].alerts[0].alertname, 'ShipPulseDown');

    const hb = await (await fetch(`${base}/api/heartbeat`)).json();
    assert.equal(hb.stale, false);
    assert.ok(hb.ageSeconds <= 1);

    const m = await (await fetch(`${base}/metrics`)).text();
    assert.match(m, /alertsink_notifications_total\{receiver="oncall-pager",status="firing"\} 1/);
    assert.match(m, /alertsink_alerts_total\{receiver="oncall-pager",alertname="ShipPulseDown",status="resolved"\} 1/);

    const html = await (await fetch(base + '/')).text();
    assert.match(html, /ShipPulseDown/);
    assert.equal(inbox.length, 3);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
