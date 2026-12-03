# 02 — This Lab, Explained Step by Step

## 1. The app and its signals
- **`server.js`** is the Lab 7 ShipPulse service, plus `POST /api/ship` (the business operation the SLO is defined on), `/metrics`, and chaos endpoints. The chaos endpoints only exist when `CHAOS_ENABLED=1`.
- **`metrics.js`** is a ~120-line Prometheus client: counters, gauges and histograms with labels, rendered in text format 0.0.4.
- **Every request** is timed in `res.on('close')`. It then increments `shippulse_http_requests_total{route,method,code}` and records one observation in `shippulse_http_request_duration_seconds`.
- **`loadgen.js`** sends 10 req/s (85 % ship, 15 % info) and exports what it saw as `shippulse_synthetic_requests_total{result="ok|error|unreachable"}`: the black-box view.
- **`alert-sink.js`** receives Alertmanager webhooks at `/hook/<receiver>`, keeps them in memory and exposes them at `/api/notifications`, at `/` as an HTML inbox, and as metrics.
- **One image runs three Deployments**, each with a different `command`.

## 2. Bringing it up (`npm run up`)
1. `kind create cluster --config k8s/kind-cluster.yaml` → 3 nodes. NodePorts are mapped to host ports 8090, 9090, 9094, 3000 and 9096.
2. Secrets:
   - `grafana-admin`, with the password from the generated `.env`;
   - `alertmanager-shippulse`, holding `monitoring/alertmanager/alertmanager.yml`.
3. `helm upgrade --install kps oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack --version 94.4.0 -f monitoring/values.yaml`. The values:
   - turn off the scrape jobs that cannot work on kind (etcd, scheduler, controller-manager, kube-proxy), so no alert is permanently firing;
   - select ServiceMonitors and rules from every namespace;
   - point Alertmanager at the existing Secret;
   - make Grafana's sidecar search all namespaces.
4. `docker build` with an immutable tag (`<commit12>-<time>`), then `kind load docker-image`.
5. `kubectl kustomize k8s` (image swapped in) → `kubectl apply`. This creates the namespace, the 3 Deployments, the Services, 3 ServiceMonitors and the dashboard ConfigMap.
6. `scripts/rules.js` wraps each plain rule file into a `PrometheusRule` (by indenting it under `spec:`) and applies it. The same file is what promtool tests.

## 3. What happens on one scrape
- Every 15 s, Prometheus asks the Kubernetes API for the endpoints behind `Service/shippulse`, then calls `GET http://<podIP>:3000/metrics` on each.
- It stores every line as a sample and adds the labels `job="shippulse"`, `namespace`, `pod` and `node` (the last one from a relabeling in the ServiceMonitor).
- Every 15 s the rule groups are evaluated, and recording rules write new series such as `namespace:shippulse_ship_error_ratio:rate5m`.

## 4. An incident, end to end (incident A in `npm run validate`)
1. The suite runs `kubectl exec <pod> -- wget --post-data= http://127.0.0.1:3000/admin/chaos?errorRate=1` on all 3 Pods.
2. Every `POST /api/ship` returns 500 and `code="500"` counters climb.
3. The recording rules show the 1m error ratio reaching 1.0 within a minute, and the 5m ratio crossing 14.4 % shortly after.
4. `ShipPulseErrorBudgetFastBurn` turns **pending**, then **firing** after `for: 1m` (measured: 125 s from the first failure).
5. Prometheus sends the alert to Alertmanager. It matches `service=shippulse` and `severity=critical`, so it goes to `oncall-pager`. After `group_wait: 5s`, the webhook reaches alert-sink (measured: 123 s).
6. The synthetic probe alert and the slow-burn alert fire next. The inhibition rule (source FastBurn) marks them `inhibitedBy`, so they are never delivered.
7. The chaos is reset. The 1m window clears, the alert resolves, and `send_resolved: true` delivers a "resolved" message (measured: 75 s after the fix).

## 5. The other incidents
| Incident | How it is caused | Expected alert → receiver |
| :--- | :--- | :--- |
| B: tail latency | 20 % of shipments get +1.5 s | `ShipPulseHighLatencyP95` → team-chat. The naive average alert stays silent |
| C: crash loop | `POST /admin/crash` on 2 Pods, twice | `ShipPulsePodRestarting` ×2 → **one** grouped notification |
| D: total outage | `kubectl scale --replicas=0` | `ShipPulseDown` → oncall-pager. The probe alert is inhibited; the white-box SLO alert is blind |

## 6. How it was checked
| Command | What it proves |
| :--- | :--- |
| `npm test` (22) | metrics format, exact counting, chaos validation, alert-sink |
| `npm run check:monitoring` | `promtool check` and 10 promtool tests, `amtool check-config` and 9 route tests, dashboard lint, kubeconform of 13 objects |
| `npm run validate` | live stack, every target and dashboard query, exact counting, 4 real incidents with delivery, inhibition and resolve timings |
| `npm run compare:naive` | naive vs this design: blips, tail latency, alert storm, broken alerting path |
| GitHub Actions | all of the static gates, then an e2e run on a fresh kind cluster |
