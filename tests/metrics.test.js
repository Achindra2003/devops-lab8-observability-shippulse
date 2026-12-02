import test from 'node:test';
import assert from 'node:assert/strict';
import { Registry } from '../metrics.js';

test('counter renders HELP, TYPE and one line per label set', () => {
  const r = new Registry();
  const c = r.counter('demo_requests_total', 'Requests.', ['code']);
  c.inc({ code: '200' });
  c.inc({ code: '200' }, 2);
  c.inc({ code: '500' });
  assert.equal(r.render(), [
    '# HELP demo_requests_total Requests.',
    '# TYPE demo_requests_total counter',
    'demo_requests_total{code="200"} 3',
    'demo_requests_total{code="500"} 1',
    '',
  ].join('\n'));
});

test('counters refuse to go down; unknown labels are rejected', () => {
  const c = new Registry().counter('demo_total', 'x', ['a']);
  assert.throws(() => c.inc({ a: '1' }, -1), /only go up/);
  assert.throws(() => c.inc({ b: '1' }), /unknown label b/);
});

test('label values are escaped', () => {
  const r = new Registry();
  r.gauge('demo_info', 'x', ['v']).set({ v: 'a"b\\c\nd' }, 1);
  assert.match(r.render(), /demo_info\{v="a\\"b\\\\c\\nd"\} 1/);
});

test('histogram buckets are cumulative and end with +Inf, _sum and _count', () => {
  const r = new Registry();
  const h = r.histogram('demo_seconds', 'Latency.', ['route'], [0.1, 0.5, 1]);
  [0.05, 0.2, 0.7, 3].forEach((v) => h.observe({ route: '/x' }, v));
  const lines = r.render().split('\n');
  assert.deepEqual(lines.slice(2, 8), [
    'demo_seconds_bucket{route="/x",le="0.1"} 1',
    'demo_seconds_bucket{route="/x",le="0.5"} 2',
    'demo_seconds_bucket{route="/x",le="1"} 3',
    'demo_seconds_bucket{route="/x",le="+Inf"} 4',
    'demo_seconds_sum{route="/x"} 3.95',
    'demo_seconds_count{route="/x"} 4',
  ]);
});

test('gauge collect callback runs at scrape time; duplicate names are rejected', () => {
  const r = new Registry();
  let v = 1;
  r.gauge('demo_live', 'x', [], (g) => g.set(v));
  v = 42;
  assert.match(r.render(), /^demo_live 42$/m);
  assert.throws(() => r.gauge('demo_live', 'x'), /duplicate/);
  assert.throws(() => r.gauge('bad-name', 'x'), /invalid metric name/);
});
