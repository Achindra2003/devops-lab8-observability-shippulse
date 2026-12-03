# Lab 8 Report: Prometheus Monitoring, Alertmanager Alerts and Grafana Dashboards

**Course:** MCA Trimester 5 — DevOps Lab (Lab 8)  
**Submission Type:** Individual Lab Submission  
**Student Name:** Achindra Sharma  
**Register Number:** 2547105  
**Class / Section:** 4MCA A  
**Application:** ShipPulse (the Lab 7 service) — SLO burn-rate alerting, routing and inhibition, dashboards as code, validated against real incidents  
**GitHub Repository:** https://github.com/Achindra2003/devops-lab8-observability-shippulse  
**Launch Command:** `npm run up`  
**URLs:** Grafana `http://localhost:3000` · Prometheus `http://localhost:9090` · Alertmanager `http://localhost:9094` · alert-sink `http://localhost:9096` · app `http://localhost:8090`

> **Evidence policy.** Every terminal figure in this report is real command output captured from the running system by `scripts/capture-evidence.py`; the raw text behind each one is in `docs/evidence/NN-*.txt`. Browser figures are headless screenshots of the real Grafana, Prometheus, Alertmanager and alert-sink pages taken during the same session. No output was typed or edited by hand.

---

## 1. Project Background & System Context

### The Challenge with Naive Monitoring
The usual first exercise for this topic is:
- Prometheus and Grafana in `docker compose`;
- a metrics library with its defaults;
- one alert such as `error rate > 5 %` that sends an email;
- a community dashboard.

Each piece "works", but the questions that matter once someone depends on the alerts stay unanswered:

1. **Are the numbers right?** A library hides what is exported. An unbounded label (raw URLs, user ids) silently multiplies time series.
2. **Is this worth waking someone?** A raw threshold fires on every blip. A long `for:` fires too late.
3. **Did anyone actually get it?** "Firing in Prometheus" is not "delivered to the right person".
4. **One problem, how many pages?** One outage triggers several rules. Without grouping and inhibition, each one notifies.
5. **What if everything is down, including the alerting?** Ratio alerts have no data to divide when the service vanishes. A broken Alertmanager sends nothing, which looks exactly like health.
6. **Is the dashboard correct?** A panel showing "No data" looks like a quiet period.

### What We Built
ShipPulse, the zero-dependency Node.js service that the Lab 7 pipelines deploy, was made observable and deployed on a 3-node kind cluster next to **kube-prometheus-stack 94.4.0**.

- **Instrumentation.** `metrics.js` is a hand-written Prometheus client using text format 0.0.4. It exposes:
  - RED metrics per route: `shippulse_http_requests_total`, `shippulse_http_request_duration_seconds` (histogram), in-flight requests;
  - a business counter (shipments ok/failed) and build info;
  - process CPU and memory, and event-loop lag;
  - the chaos currently injected.
- **Collection.** The Prometheus Operator scrapes ShipPulse, the synthetic users and alert-sink through **ServiceMonitors** every 15 s.
- **Rules.**
  - Recording rules turn counters into an **SLO** (99 % of `POST /api/ship` succeed): error ratios, burn rates, remaining budget, p50/p95/p99 and the mean.
  - Seven alerting rules: multi-window burn-rate page and ticket, `absent()` outage, black-box probe, p95 latency, crash loop, replicas.
  - Two naive rules run in **shadow mode** for comparison.
- **Alertmanager.** A version-controlled routing tree: critical alerts to `oncall-pager`, warnings to `team-chat`, plus grouping, three inhibition rules and a dead man's switch.
- **Grafana.** A 25-panel dashboard provisioned from a ConfigMap.
- **Proof.**
  - Static: 22 unit tests, 10 promtool rule tests, 9 amtool route tests, dashboard lint, kubeconform.
  - Live: `npm run validate`, 4 real incidents.
  - Comparison: `npm run compare:naive`.
  - CI: GitHub Actions runs the static gates, then an end-to-end incident on a fresh cluster.

### Experimental Environment

| Component | Version / Detail |
| :--- | :--- |
| Host OS | Windows 11, Docker Desktop (engine 29.1.3, WSL2 backend, 7 GB) |
| Cluster | kind v0.27.0 — Kubernetes v1.32.2; `shippulse-obs-control-plane`, `-worker`, `-worker2` |
| Monitoring | kube-prometheus-stack 94.4.0 (OCI chart): Prometheus Operator v0.95.2, Prometheus v3.16.0, Alertmanager v0.35.1, Grafana 13.3.2, kube-state-metrics v2.20.0, node-exporter v1.13.1 |
| App | Node.js 22 (alpine image), 3 replicas; loadgen 10 req/s; alert-sink |
| Static tools | promtool (prometheus:v3.16.0), amtool (alertmanager:v0.35.1), kubeconform v0.6.7 + datreeio CRD catalog, hadolint 2.12.0 — all from pinned images |
| Client tools | kubectl v1.34.1, Helm v4.3.2, Node.js v22.17.0, gh 2.85.0 |

---

![Screenshot 10: Grafana dashboard](screenshots/10-grafana-dashboard.png)  
*Figure 1: The ShipPulse dashboard in Grafana, provisioned from `k8s/dashboards/shippulse-slo.json`: SLO stats, error ratio against the burn thresholds, mean vs percentiles, white-box vs black-box, saturation and delivered notifications.*

---

## 2. Environment and the Monitoring Stack as Code

### Bringing it up (`npm run up`)
1. `kind create cluster --config k8s/kind-cluster.yaml` creates 3 nodes. Each UI is a NodePort on a fixed host port. Alertmanager is on **9094** and alert-sink on **9096**, because Windows HTTP.sys holds 9093 and 9095 on this machine.
2. Two Secrets are created:
   - `grafana-admin` (password generated into the git-ignored `.env`);
   - `alertmanager-shippulse` (from `monitoring/alertmanager/alertmanager.yml`).
3. `helm upgrade --install kps oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack --version 94.4.0 -f monitoring/values.yaml`.
4. The ShipPulse image is built with an immutable tag (`<commit12>-<time>`) and loaded into every node.
5. `k8s/` is applied: the app, loadgen, alert-sink, three ServiceMonitors and the dashboard ConfigMap. Then the rule files are applied as PrometheusRule objects.

### Choices in `monitoring/values.yaml`
| Setting | Why |
| :--- | :--- |
| `kubeEtcd/kubeScheduler/kubeControllerManager/kubeProxy.enabled: false` and the matching `defaultRules` off | kind binds these to 127.0.0.1 inside the node. Left on, they would ship alerts that fire forever, and people learn to ignore alerts |
| `*SelectorNilUsesHelmValues: false` | select ServiceMonitors and rules from every namespace: the app team owns its monitoring objects |
| `alertmanagerSpec.useExistingSecret` + `configSecret` | the routing tree stays a plain file that amtool can test, instead of being inlined in Helm values |
| `grafana.sidecar.dashboards.searchNamespace: ALL` | the dashboard ships with the app, in namespace `shippulse` |
| anonymous `Viewer` | headless screenshots; editing still needs admin |

![Screenshot 01: cluster and stack](screenshots/01-cluster-stack.png)  
*Figure 2: 3-node cluster, the `kps` Helm release and every monitoring Pod running.*

### One rule file, two consumers
promtool tests plain rule files, but the Operator wants `PrometheusRule` objects. `scripts/rules.js` wraps each file by indenting it under `spec:`, with no YAML library and no second copy. The file that is tested is the file that runs.

---

## 3. Instrumentation (`/metrics`)

```text
# TYPE shippulse_http_requests_total counter
shippulse_http_requests_total{route="/api/ship",method="POST",code="201"} 4211
# TYPE shippulse_http_request_duration_seconds histogram
shippulse_http_request_duration_seconds_bucket{route="/api/ship",method="POST",le="0.05"} 4105
shippulse_http_request_duration_seconds_bucket{route="/api/ship",method="POST",le="+Inf"} 4211
shippulse_build_info{version="2.0.0",commit="…",built_by="local",build_number=""} 1
```
*(Format example. The live excerpt is Figure 3.)*

- **Bounded labels.** Every URL maps to a fixed route set, and anything unknown becomes `other`. A unit test sends random URLs and checks they all map to `other`.
- **Histograms, not averages.** Buckets can be summed across Pods and turned into p95 afterwards. A per-Pod percentile cannot be averaged.
- **Exactness.** The suite sends 40 requests (a new TCP connection each, so they spread across Pods) and checks that the counter summed over 3 Pods rose by **exactly 40**.
- **Black-box.** `loadgen` exports `shippulse_synthetic_requests_total{result="ok|error|unreachable"}`: what users experience, even when ShipPulse cannot report anything.

![Screenshot 02: app and metrics](screenshots/02-app-metrics.png)  
*Figure 3: ShipPulse, loadgen and alert-sink with their ServiceMonitors and PrometheusRules, and a live `/metrics` excerpt.*

![Screenshot 04: targets and rules](screenshots/04-targets-rules.png)  
*Figure 4: Every scrape target is up, and the three ShipPulse rule groups evaluate with health `ok`.*

---

## 4. Rules: an SLO and Alerts Worth Waking Up For

**SLO:** 99 % of `POST /api/ship` succeed. The error budget is 1 %, and the burn rate is the error ratio divided by 1 %.

| Alert | Condition | Severity → receiver |
| :--- | :--- | :--- |
| `ShipPulseErrorBudgetFastBurn` | burn > 14.4 over 5m **and** 1m, `for: 1m` | critical → oncall-pager |
| `ShipPulseErrorBudgetSlowBurn` | burn > 6 over 30m **and** 5m, `for: 2m` | warning → team-chat |
| `ShipPulseDown` | `absent(up{job="shippulse"} == 1)`, `for: 30s` | critical → oncall-pager |
| `ShipPulseSyntheticProbeFailing` | > 50 % of synthetic requests fail, `for: 1m` | critical → oncall-pager |
| `ShipPulseHighLatencyP95` | p95 > 500 ms with traffic, `for: 1m` | warning → team-chat |
| `ShipPulsePodRestarting` | > 1 restart in 5 m (per Pod) | warning → team-chat |
| `ShipPulseReplicasUnavailable` | available < desired, `for: 2m` | warning → team-chat |

The windows follow the Google SRE Workbook's multi-window, multi-burn-rate pattern, **time-compressed** for a lab session: 5m/1m and 30m/5m instead of 1h/5m and 6h/30m on a 30-day SLO. The long window proves the burn matters; the short one makes the alert resolve quickly. Every alert carries `summary`, `description` and a `runbook_url` into [`RUNBOOK.md`](RUNBOOK.md).

### Unit tests for the rules
`promtool test rules` feeds synthetic series and asserts the exact alerts, labels and annotations. The ten cases:

1. Healthy service: error ratio is exactly 0, not "no data".
2. Fast burn pages.
3. An 8 % slow burn opens a ticket, not a page.
4. A 30 s blip: the naive alert fires, the burn-rate alert does not.
5. Tail latency: the mean is 180 ms so the average alert is silent; the p95 alert fires.
6. Total outage: `absent()` fires.
7. Black-box failure.
8. Crash loop.
9. Replicas unavailable.
10. Recovery: `ShipPulseDown` keeps firing for 1 minute after the target is back, so its symptoms cannot leak a page.

---

## 5. Alertmanager: Routing, Grouping, Inhibition, Dead Man's Switch

```yaml
route:
  receiver: platform-inbox
  group_by: [alertname, namespace]
  group_wait: 10s
  group_interval: 30s
  repeat_interval: 4h
  routes:
    - { matchers: [alertname = "Watchdog"], receiver: deadmans-switch, repeat_interval: 1m }
    - { matchers: [team = "naive"],         receiver: naive-inbox }          # shadow alerts
    - matchers: [service = "shippulse"]
      receiver: team-chat
      routes:
        - { matchers: [severity = "critical"], receiver: oncall-pager }
inhibit_rules:
  - ShipPulseDown            mutes every other ShipPulse alert   (equal: namespace)
  - ...FastBurn              mutes SlowBurn and SyntheticProbeFailing
  - severity=critical        mutes severity=warning of the same alertname
```
*(Abridged. The full file is `monitoring/alertmanager/alertmanager.yml`.)*

- **Tested.** `amtool check-config` and 9 route cases (labels → receiver).
- **Delivery is recorded.** Every receiver is a webhook into **alert-sink**, which stores the receiver, status, alerts and group key. That is how the suite proves who was told, once, and that the resolve message arrived.

![Screenshot 03: static gates](screenshots/03-static-gates.png)  
*Figure 5: Static gates: 22 unit tests, lint, promtool (rules check + 10 tests), amtool (config + 9 routes), dashboard lint, kubeconform (13 objects).*

![Screenshot 07: routing](screenshots/07-alertmanager-routing.png)  
*Figure 6: The routing tree Alertmanager actually runs, and every notification alert-sink received, by receiver.*

---

## 6. Grafana: Dashboard as Code

- `k8s/dashboards/shippulse-slo.json` (uid `shippulse-slo`, 25 panels) is generated into a ConfigMap labelled `grafana_dashboard: "1"`. The Grafana sidecar loads it, and UI editing is off.
- It has `$datasource` and `$namespace` variables, plus annotations for firing alerts and Pod (re)starts.
- **Row 1, SLO:** availability, budget left, 5m burn, p95, throughput, alerts firing, Pods up, synthetic success, injected chaos, running commit, dead man's switch age.
- **Rows 2–3:** requests by route/status, error ratio vs the 6 % and 14.4 % lines, burn rate, mean vs p50/p95/p99.
- **Row 4:** latency heatmap, and white-box vs black-box success.
- **Rows 5–6:** CPU, memory, event-loop lag, restarts, replicas, notifications by receiver, a live alerts table.
- **Checked twice:**
  - statically: stable uid, unique ids, datasource variables;
  - live: all 34 panel queries run against Prometheus and must return data.

![Screenshot 15: dashboard during incident](screenshots/15-grafana-incident.png)  
*Figure 7: The same dashboard during a live incident (every shipment failing): burn rate far above 14.4x, budget exhausted, alert annotations on the graphs.*

![Screenshot 16: Prometheus alerts during incident](screenshots/16-prometheus-alerts-incident.png)  
*Figure 8: Prometheus `/alerts` during the incident.*

![Screenshot 17: incident alerts](screenshots/17-incident-alerts.png)  
*Figure 9: During the incident, what fired in Prometheus, what Alertmanager suppressed (inhibited), and what actually reached a human.*

---

## 7. Results: Real Incidents (`npm run validate`)

| Incident | How it was caused | Result |
| :--- | :--- | :--- |
| A: every shipment fails | `errorRate=1` on all Pods | FastBurn fired at 125 s; `oncall-pager` notified at 123 s; team chat not notified. 4 alerts firing (fast burn, slow burn, probe, naive shadow) → **1 page**: slow burn and probe `inhibitedBy` FastBurn. Resolve message 75 s after the fix |
| B: 20 % of shipments +1.5 s | latency chaos | p95 **2.14 s** while the mean was **0.33 s**; `ShipPulseHighLatencyP95` → team-chat at 113 s, not the pager; the naive average alert stayed silent; resolved 87 s after the fix |
| C: two Pods crash twice | `POST /admin/crash` | `ShipPulsePodRestarting` fired once per Pod; both travelled in one alert group |
| D: scaled to zero | `kubectl scale --replicas=0` | `ShipPulseDown` paged at 64 s; the black-box probe saw it; the white-box error ratio returned **no data**, so the SLO alert was blind; 0 symptom notifications (inhibited); resolved 77 s after scale-up (includes the 1m `keep_firing_for`) |

Also checked:
- every monitoring Pod Ready, 27/27 targets up, 26 rules healthy;
- all 34 dashboard queries return data;
- 40 → 40 exact counting;
- white-box and black-box agree (8.51 vs 8.58 shipments/s);
- Watchdog heartbeats kept arriving through all incidents.

![Screenshot 05: validate](screenshots/05-validate.png)  
*Figure 10: `npm run validate`, the full run with four real incidents.*

![Screenshot 13: alert-sink](screenshots/13-alert-sink.png)  
*Figure 11: alert-sink, the inbox of every notification Alertmanager delivered, with the dead man's switch status.*

### In CI
GitHub Actions runs the six static gates in parallel, then an **e2e** job:
1. `helm/kind-action` creates the same kind cluster;
2. `npm run up` installs the stack and the app;
3. `validate --quick` injects incident A on a fresh runner.

Result: **19/19**. Page at 103 s, resolve message 60 s after the fix.

![Screenshot 08: GitHub Actions](screenshots/08-github-actions.png)  
*Figure 12: Observability CI on GitHub: static gates, then the end-to-end incident on a real cluster.*

---

## 8. Measured Baseline: Naive Alerting vs This Design (`npm run compare:naive`)

| Naive practice | What was measured | What ShipPulse does instead |
| :--- | :--- | :--- |
| Raw 1m threshold, no `for:` | four 20 s blips → 4 firing episodes, 8 notifications | burn rate on two windows: 0 pages, peak burn 12.0x < 14.4x; one slow-burn ticket to team chat (≈ 11 % of shipments really failed) |
| Average latency | 15 % of requests at +1.5 s: mean 0.228 s (under 500 ms), naive alert silent | p95 1.95 s (p99 2.39 s) → alert fires |
| Every alert notifies | full outage: 4 alerts firing | routing + inhibition: 1 page (`ShipPulseErrorBudgetFastBurn` to `oncall-pager`) |
| No dead man's switch | Alertmanager down during an outage: Prometheus fires, 0 pages | heartbeat flagged stale (176 s old, threshold 120 s); the delayed page arrives 72 s after the restore |

![Screenshot 06: naive vs production](screenshots/06-naive-vs-production.png)  
*Figure 13: `npm run compare:naive`, measured on the live cluster.*

---

## 9. Beyond the Baseline: Self-Learning Initiatives

Full write-up in [`SELF_LEARNING.md`](SELF_LEARNING.md).

1. **Hand-written instrumentation with bounded cardinality.** The exposition format is pinned by unit tests; 40 → 40 exact counting live.
2. **An SLO with multi-window, multi-burn-rate alerts.** Recording rules for ratios, burn rate, budget and percentiles.
3. **Rules and routing as tested code.** promtool and amtool from the cluster's own image versions, in CI.
4. **Delivery proven, not assumed.** alert-sink records receiver, status and timing for every notification.
5. **One page per problem.** Severity routing, grouping, three inhibition rules: 4 firing → 1 page.
6. **White-box + black-box.** `absent()` and synthetic users catch the outage that ratio alerts cannot see.
7. **Dead man's switch.** A Watchdog heartbeat detects a broken alerting path.
8. **Dashboards as code, verified.** Provisioned ConfigMap, lint, and 34/34 live queries.
9. **Shadow-mode naive alerts.** Measured side by side on the same incidents without paging anyone.
10. **Runbooks and an e2e CI.** Every alert links to its runbook; GitHub Actions reproduces an incident on a fresh cluster.

---

## 10. Problems Encountered & Resolutions

| Problem | Root cause | Resolution |
| :--- | :--- | :--- |
| Host ports 9093/9095 unusable | held by Windows HTTP.sys (PID 4) | Alertmanager mapped to 9094, alert-sink to 9096 |
| alert-sink never became Ready; loadgen metrics missing | the image sets `PORT=3000` for the app, and the sidecar processes read the same variable | separate `SINK_PORT` / `METRICS_PORT` |
| First CI run failed at kubeconform | transient GHCR `EOF` while pulling the image | explicit pull with 3 attempts |
| "Prometheus scrapes 3 Pods" failed right after a deploy | terminated Pods linger as down targets; `rate()` needs two samples | the suite waits for the 3 current Pods and populated rules first |
| Healthy-baseline check saw a 50 % error ratio | the previous run's incident was still inside the 5 m window | the warm-up waits for the window to clear — measure the measurement |
| All 40 test requests hit one Pod | HTTP keep-alive reuses one connection, so kube-proxy balances only once | a new connection per request (`agent: false`) |
| "One notification carries both Pods" failed | the Pods crossed the threshold in different evaluations; Alertmanager sent the first, then the group update after `group_interval` | the correct assertion is one alert group (one `groupKey`), not one first message |
| In a full outage the black-box probe paged 15 s **before** `ShipPulseErrorBudgetFastBurn` fired: 2 pages for one outage (first `compare:naive` run) | inhibition only suppresses targets while the source is firing; both alerts had `for: 1m`, and the probe's 1-minute ratio crosses its threshold sooner than the 5-minute burn rate | `for: 2m` on `ShipPulseSyntheticProbeFailing`, so FastBurn always fires first; a promtool case (probe still pending at 7m) fails on the old rule and passes on the new one. Re-run: 4 alerts → 1 page |
| After an outage, on-call got a page for `ShipPulseSyntheticProbeFailing` 15 s after `ShipPulseDown` resolved | inhibition lasts only while the source fires; the probe's 1-minute window still held the outage when the source cleared | `keep_firing_for: 1m` on `ShipPulseDown`, so the cause outlives its symptoms; promtool test 10 pins it |
| "One page for one problem" counted an extra notification | a *resolved* message from the previous run's crash loop arrived inside the window | count only *firing* notifications |
| Alertmanager cluster status `disabled` | one replica has no gossip cluster | accepted for a single replica |
| Every docs push started a 20-minute e2e run | no path filter | `paths-ignore` for docs, and `concurrency` cancels superseded runs |

## 11. Key Learnings & Engineering Reflections

1. **An alert is a promise to a person.** It should mean "act now". Burn-rate alerts with `for:` are tuned to user impact, not to noise.
2. **Fired is not delivered.** Without recording delivery, the routing tree is only a guess. alert-sink turned every routing and inhibition claim into a check.
3. **The absence of data is data.** A dead service has no error ratio, and a dead Alertmanager sends no alerts. `absent()`, a black-box probe and a dead man's switch cover what ratios cannot.
4. **Averages lie about users.** The mean of 0.33 s hid that one user in five waited about 1.5 s.
5. **Monitoring config is code.** One rule file tested by promtool and applied unchanged, a routing tree tested by amtool, and a dashboard linted and queried in CI.

## 12. Limitations & Threats to Validity

- SLO windows are time-compressed (5m/1m and 30m/5m with a 30-minute budget). Thresholds and windows would be re-derived for a 30-day SLO.
- There is one Prometheus and one Alertmanager replica with no persistent volume. A restart loses history, silences and notification state. Production would use replicas, persistent storage, and long-term storage such as Thanos or Mimir.
- alert-sink stands in for PagerDuty and Slack. Delivery is proven to a webhook, not to a phone.
- Chaos endpoints are unauthenticated (lab only, `CHAOS_ENABLED=1`). Grafana allows anonymous read-only access for screenshots.
- All nodes run on one machine, so a real node or network failure is not simulated.

## 13. Reproduction

```powershell
npm test ; npm run check:monitoring
npm run up                                   # kind + kube-prometheus-stack + ShipPulse
npm run validate ; npm run compare:naive     # ~20 min each, real incidents
python scripts/capture-evidence.py           # regenerates every figure
python scripts/build-pdf.py                  # docs/2547105_Lab8.pdf
npm run down
```
