// One command from nothing to a fully observed ShipPulse. Safe to re-run.
//   node scripts/up.js              cluster + monitoring stack + app
//   node scripts/up.js --app-only   rebuild the image and re-apply app, rules, dashboard and Alertmanager config
//
// 1. kind cluster "shippulse-obs" (1 control-plane + 2 workers, UIs on fixed host ports)
// 2. Secrets: Grafana admin (password from the git-ignored .env) and the Alertmanager config
// 3. kube-prometheus-stack 94.4.0 (Helm, OCI chart) with monitoring/values.yaml
// 4. ShipPulse image with an immutable tag, loaded into the kind nodes
// 5. k8s/ (app, loadgen, alert-sink, ServiceMonitors, dashboard ConfigMap) + PrometheusRules
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { CLUSTER, pinKubeconfig } from './kube.js';
import { allPrometheusRules } from './rules.js';

const CHART = 'oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack';
const CHART_VERSION = '94.4.0';
const appOnly = process.argv.includes('--app-only');

const sh = (cmd, opts = {}) => execSync(cmd, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts }).trim();
const run = (cmd) => execSync(cmd, { stdio: 'inherit' });
const tryRun = (cmd) => { try { return sh(cmd); } catch { return null; } };
const apply = (yaml) => console.log(sh('kubectl apply -f -', { input: yaml }));
const step = (msg) => console.log(`\n==> ${msg}`);

// ---------- 1. cluster ----------
if (!appOnly) {
  step(`kind cluster "${CLUSTER}"`);
  if (!sh('kind get clusters').split(/\r?\n/).includes(CLUSTER)) run('kind create cluster --config k8s/kind-cluster.yaml');
  else console.log('already exists');
}
pinKubeconfig();

// ---------- 2. secrets ----------
if (!fs.existsSync('.env')) {
  fs.writeFileSync('.env', `GRAFANA_ADMIN_PASSWORD=${crypto.randomBytes(12).toString('base64url')}\n`);
  console.log('generated .env (Grafana admin password, git-ignored)');
}
const grafanaPassword = fs.readFileSync('.env', 'utf8').match(/^GRAFANA_ADMIN_PASSWORD=(.*)$/m)[1].trim();

step('namespace + secrets (Grafana admin, Alertmanager config)');
apply(sh('kubectl create namespace monitoring --dry-run=client -o yaml'));
apply(sh(`kubectl -n monitoring create secret generic grafana-admin --from-literal=admin-user=admin --from-literal=admin-password=${grafanaPassword} --dry-run=client -o yaml`));
apply(sh('kubectl -n monitoring create secret generic alertmanager-shippulse --from-file=alertmanager.yaml=monitoring/alertmanager/alertmanager.yml --dry-run=client -o yaml'));

// ---------- 3. monitoring stack ----------
if (!appOnly) {
  step(`kube-prometheus-stack ${CHART_VERSION} (first install pulls ~10 images: a few minutes)`);
  run(`helm upgrade --install kps ${CHART} --version ${CHART_VERSION} -n monitoring -f monitoring/values.yaml --wait --timeout 15m`);
}

// ---------- 4. image ----------
const sha = tryRun('git rev-parse HEAD') || 'unknown';
const dirty = sha !== 'unknown' && tryRun('git status --porcelain') ? '-dirty' : '';
const tag = `${sha === 'unknown' ? 'local' : sha.slice(0, 12)}${dirty}-${Date.now().toString(36)}`;   // immutable: every build is distinct
const image = `shippulse:${tag}`;
step(`build ${image}`);
run(`docker build -q -t ${image} --build-arg GIT_SHA=${sha} --build-arg BUILT_BY=${process.env.GITHUB_ACTIONS ? 'github-actions' : 'local'} `
  + `--build-arg BUILD_NUMBER=${process.env.GITHUB_RUN_NUMBER || ''} --build-arg BUILD_TIME=${new Date().toISOString()} .`);
run(`kind load docker-image ${image} --name ${CLUSTER}`);

// ---------- 5. app + rules ----------
step('apply k8s/ and PrometheusRules');
apply(sh('kubectl kustomize k8s').replaceAll('image: shippulse:dev', `image: ${image}`));
apply(allPrometheusRules());
for (const d of ['shippulse', 'loadgen', 'alert-sink']) run(`kubectl -n shippulse rollout status deploy/${d} --timeout=180s`);

console.log(`
ShipPulse is observed:
  app            http://localhost:8090
  Grafana        http://localhost:3000   (admin / password in .env; anonymous viewers read-only)
  Prometheus     http://localhost:9090
  Alertmanager   http://localhost:9094
  alert-sink     http://localhost:9096
Next: npm run validate`);
