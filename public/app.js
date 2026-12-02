// ShipPulse page: which build and Pod served this request, and what chaos is injected into it.
const $ = (id) => document.getElementById(id);
const set = (id, v) => { $(id).textContent = v ?? '—'; };

async function refresh() {
  try {
    const info = await (await fetch('/api/info', { cache: 'no-store' })).json();
    const { student: s, build: b, runtime: r } = info;
    set('student', `${s.name} (${s.regNo}) — ${s.class}`);
    set('environment', r.environment);
    set('platform', r.platform);
    set('ready', info.ready ? 'ready' : 'NOT READY');
    $('ready').className = 'pill ' + (info.ready ? 'ok' : 'bad');
    $('envBanner').dataset.env = r.environment;
    set('commit', b.commit.slice(0, 12));
    set('version', b.version);
    set('builtBy', b.builtBy);
    set('buildNumber', b.buildNumber);
    set('builtAt', b.builtAt);
    set('instance', r.instance);
    set('node', r.node);
    set('uptime', `${r.uptimeSeconds}s`);
    const c = info.chaos;
    set('chaosErrors', c ? `${Math.round(c.errorRate * 100)} %` : 'disabled');
    set('chaosLatency', c ? (c.latencyMs ? `+${c.latencyMs} ms on ${Math.round(c.latencyRate * 100)} %` : 'none') : 'disabled');
  } catch {
    set('ready', 'unreachable');
    $('ready').className = 'pill bad';
  }
}

refresh();
setInterval(refresh, 3000);
