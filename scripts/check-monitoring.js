// Static gates for the monitoring code, run identically on a laptop and in GitHub Actions.
// Every tool runs from its official image at the version the cluster runs, so a rule that passes
// here is parsed by the same Prometheus that will evaluate it.
//
//   node scripts/check-monitoring.js [rules] [alertmanager] [dashboards] [manifests]   (default: all)
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { allPrometheusRules, RULE_FILES } from './rules.js';
import { lintDashboard } from './dashboard-lint.js';

const PROMETHEUS = 'quay.io/prometheus/prometheus:v3.16.0';
const ALERTMANAGER = 'quay.io/prometheus/alertmanager:v0.35.1';
const KUBECONFORM = 'ghcr.io/yannh/kubeconform:v0.6.7';
const ROOT = process.cwd();
const MON = path.join(ROOT, 'monitoring');

const wanted = process.argv.slice(2);
const want = (name) => !wanted.length || wanted.includes(name);
let failed = 0;

function step(title, fn) {
  console.log(`\n--- ${title}`);
  try {
    const out = fn();
    if (out) console.log(out.trimEnd());
  } catch (e) {
    failed++;
    console.log(`${(e.stdout || '').toString()}${(e.stderr || '').toString()}`.trimEnd() || e.message);
    console.log(`FAIL ${title}`);
  }
}

// Registries blip (a GHCR "EOF" failed the first CI run): pull explicitly, up to 3 attempts.
const pulled = new Set();
function pull(image) {
  if (pulled.has(image)) return;
  for (let i = 1; ; i++) {
    try { execFileSync('docker', ['pull', '-q', image], { stdio: 'pipe' }); break; }
    catch (e) { if (i === 3) throw e; execFileSync(process.execPath, ['-e', 'setTimeout(()=>{},5000)']); }
  }
  pulled.add(image);
}

const docker = (image, entrypoint, args, opts = {}) => pull(image) ?? execFileSync('docker',
  ['run', '--rm', '-i', '-v', `${MON}:/monitoring:ro`, '-w', '/monitoring', '--entrypoint', entrypoint, image, ...args],
  { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts });

if (want('rules')) {
  const rel = RULE_FILES.map((f) => path.relative('monitoring', f).replace(/\\/g, '/'));
  step('promtool check rules', () => docker(PROMETHEUS, 'promtool', ['check', 'rules', ...rel]));
  step('promtool test rules (synthetic series -> expected alerts)', () =>
    docker(PROMETHEUS, 'promtool', ['test', 'rules', 'tests/shippulse.rules.test.yml']));
}

if (want('alertmanager')) {
  step('amtool check-config', () => docker(ALERTMANAGER, 'amtool', ['check-config', 'alertmanager/alertmanager.yml']));
  step('amtool route tests (labels -> receiver)', () => {
    const cases = JSON.parse(fs.readFileSync('monitoring/alertmanager/route-tests.json', 'utf8'));
    const lines = [];
    let bad = 0;
    for (const c of cases) {
      const labels = Object.entries(c.labels).map(([k, v]) => `${k}=${v}`);
      try {
        docker(ALERTMANAGER, 'amtool', ['config', 'routes', 'test', '--config.file=alertmanager/alertmanager.yml',
          `--verify.receivers=${c.receivers.join(',')}`, ...labels]);
        lines.push(`ok    ${c.name.padEnd(42)} -> ${c.receivers.join(',')}`);
      } catch (e) {
        bad++;
        lines.push(`FAIL  ${c.name.padEnd(42)} -> expected ${c.receivers.join(',')}, ${(e.stdout || e.message).trim()}`);
      }
    }
    lines.push(`routes: ${cases.length - bad}/${cases.length} cases OK`);
    if (bad) throw Object.assign(new Error(lines.join('\n')), { stdout: lines.join('\n') });
    return lines.join('\n');
  });
}

if (want('dashboards')) {
  for (const f of fs.readdirSync('k8s/dashboards').filter((n) => n.endsWith('.json'))) {
    step(`dashboard lint ${f}`, () => {
      const problems = lintDashboard(JSON.parse(fs.readFileSync(path.join('k8s/dashboards', f), 'utf8')));
      if (problems.length) throw new Error(problems.join('\n'));
      return `dashboard: ${f} OK`;
    });
  }
}

if (want('manifests')) {
  step('kubeconform (app manifests + PrometheusRules, CRDs from the datreeio catalog)', () => {
    const yaml = execSync('kubectl kustomize k8s', { encoding: 'utf8' }) + '---\n' + allPrometheusRules();
    pull(KUBECONFORM);
    return execFileSync('docker', ['run', '--rm', '-i', KUBECONFORM, '-strict', '-summary', '-kubernetes-version', '1.32.0',
      '-schema-location', 'default',
      '-schema-location', 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json',
      '-'], { input: yaml, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  });
}

console.log(`\n${failed ? `FAIL: ${failed} check(s) failed` : 'check:monitoring: all checks passed'}`);
process.exit(failed ? 1 : 0);
