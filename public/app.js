// ShipPulse dashboard: shows which build is serving this request.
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
  } catch {
    set('ready', 'unreachable');
    $('ready').className = 'pill bad';
  }
}

refresh();
setInterval(refresh, 3000);
