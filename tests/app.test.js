import test from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  APP_VERSION: '1.2.3',
  GIT_SHA: 'abc1234',
  BUILD_NUMBER: '42',
  BUILT_BY: 'jenkins',
  DEPLOY_ENV: 'staging',
  POD_NAME: 'shippulse-test',
  CHAOS_ENABLED: '1',
});

const { default: server, buildInfo, runtimeInfo, routeLabel, setChaos, resetChaos, chaos } = await import('../server.js');

test('buildInfo falls back to safe defaults when nothing is stamped', () => {
  assert.deepEqual(buildInfo({}), { version: '0.0.0-dev', commit: 'unknown', buildNumber: null, builtBy: 'local', builtAt: null });
});

test('runtimeInfo detects the platform', () => {
  assert.equal(runtimeInfo({ KUBERNETES_SERVICE_HOST: '10.96.0.1' }).platform, 'kubernetes');
  assert.equal(runtimeInfo({ RENDER: 'true' }).platform, 'render');
  assert.equal(runtimeInfo({}).platform, 'local');
});

test('route labels are a fixed set (bounded cardinality)', () => {
  assert.equal(routeLabel('/api/ship'), '/api/ship');
  assert.equal(routeLabel('/style.css'), 'static');
  assert.equal(routeLabel('/users/123/orders/456'), 'other');
  assert.equal(routeLabel('/random-' + Math.random()), 'other');
});

test('chaos parameters are validated and clamped', () => {
  resetChaos();
  assert.deepEqual(setChaos(new URLSearchParams('errorRate=7&latencyMs=-5')), { errorRate: 1, latencyMs: 0, latencyRate: 0 });
  assert.deepEqual(setChaos(new URLSearchParams('latencyMs=800')), { errorRate: 1, latencyMs: 800, latencyRate: 1 });
  assert.throws(() => setChaos(new URLSearchParams('errorRate=abc')), /must be a number/);
  resetChaos();
  assert.deepEqual({ ...chaos }, { errorRate: 0, latencyMs: 0, latencyRate: 0 });
});

test('ShipPulse HTTP contract', async (t) => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const metricValue = async (line) => {
    const text = (await get('/metrics')).body;
    const hit = text.split('\n').find((l) => l.startsWith(line + ' '));
    return hit ? Number(hit.slice(line.length + 1)) : 0;
  };
  const get = async (p, method = 'GET') => {
    const res = await fetch(base + p, { method });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
  };

  await t.test('/healthz and /readyz are 200', async () => {
    assert.equal((await get('/healthz')).status, 200);
    assert.equal((await get('/readyz')).status, 200);
  });

  await t.test('/version reports the build stamp the pipeline verifies', async () => {
    const { body } = await get('/version');
    assert.equal(body.commit, 'abc1234');
    assert.equal(body.buildNumber, '42');
    assert.equal(body.builtBy, 'jenkins');
  });

  await t.test('/api/info carries student, build and runtime', async () => {
    const { body } = await get('/api/info');
    assert.equal(body.student.regNo, '2547105');
    assert.equal(body.runtime.environment, 'staging');
    assert.equal(body.runtime.instance, 'shippulse-test');
  });

  await t.test('FAIL_READINESS=1 makes /readyz 503 but keeps /healthz 200', async () => {
    process.env.FAIL_READINESS = '1';
    try {
      assert.equal((await get('/readyz')).status, 503);
      assert.equal((await get('/healthz')).status, 200);
    } finally {
      delete process.env.FAIL_READINESS;
    }
  });

  await t.test('dashboard is served; path traversal is not', async () => {
    const page = await get('/');
    assert.equal(page.status, 200);
    assert.match(page.body, /ShipPulse/);
    assert.equal((await get('/../server.js')).status, 404);
    assert.equal((await get('/%2e%2e/server.js')).status, 404);
  });

  await t.test('writes are rejected outside /api/ship and /admin', async () => {
    assert.equal((await get('/version', 'POST')).status, 405);
    assert.equal((await get('/api/ship')).status, 405);
  });

  await t.test('POST /api/ship creates a shipment and is counted exactly', async () => {
    const before = await metricValue('shippulse_http_requests_total{route="/api/ship",method="POST",code="201"}');
    for (let i = 0; i < 5; i++) assert.equal((await get('/api/ship', 'POST')).status, 201);
    const after = await metricValue('shippulse_http_requests_total{route="/api/ship",method="POST",code="201"}');
    assert.equal(after - before, 5);
  });

  await t.test('/metrics is valid exposition with RED metrics, build info and chaos gauges', async () => {
    const res = await fetch(base + '/metrics');
    assert.match(res.headers.get('content-type'), /text\/plain; version=0\.0\.4/);
    const text = await res.text();
    assert.match(text, /# TYPE shippulse_http_requests_total counter/);
    assert.match(text, /# TYPE shippulse_http_request_duration_seconds histogram/);
    assert.match(text, /shippulse_http_request_duration_seconds_bucket\{route="\/api\/ship",method="POST",le="\+Inf"\} \d+/);
    assert.match(text, /shippulse_build_info\{version="1.2.3",commit="abc1234",built_by="jenkins",build_number="42"\} 1/);
    assert.match(text, /^shippulse_chaos_error_ratio 0$/m);
    assert.match(text, /^process_cpu_seconds_total [\d.]+$/m);
  });

  await t.test('chaos errorRate=1 fails every shipment with 500 and counts it', async () => {
    assert.equal((await get('/admin/chaos?errorRate=1', 'POST')).status, 200);
    const before = await metricValue('shippulse_shipments_total{result="failed"}');
    assert.equal((await get('/api/ship', 'POST')).status, 500);
    assert.equal(await metricValue('shippulse_shipments_total{result="failed"}'), before + 1);
    assert.equal(await metricValue('shippulse_chaos_error_ratio'), 1);
    assert.equal((await get('/admin/chaos', 'DELETE')).status, 200);
    assert.equal((await get('/api/ship', 'POST')).status, 201);
  });

  await t.test('chaos latency shows up in the latency histogram', async () => {
    await get('/admin/chaos?latencyMs=300', 'POST');
    const slow = 'shippulse_http_request_duration_seconds_bucket{route="/api/ship",method="POST",le="0.25"}';
    const all = 'shippulse_http_request_duration_seconds_count{route="/api/ship",method="POST"}';
    const [s0, a0] = [await metricValue(slow), await metricValue(all)];
    await get('/api/ship', 'POST');
    assert.equal(await metricValue(all), a0 + 1);
    assert.equal(await metricValue(slow), s0, 'a 300 ms request must not land in the <=0.25 s bucket');
    await get('/admin/chaos', 'DELETE');
  });

  await t.test('admin endpoints disappear when chaos is disabled', async () => {
    process.env.CHAOS_ENABLED = '0';
    try {
      assert.equal((await get('/admin/chaos', 'POST')).status, 404);
      assert.equal((await get('/admin/crash', 'POST')).status, 404);
    } finally {
      process.env.CHAOS_ENABLED = '1';
    }
  });

  await new Promise((r) => server.close(r));
});
