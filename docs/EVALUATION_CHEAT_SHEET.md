# Lab 8 Evaluation Quick-Reference Cheat Sheet
**Course:** MCA Trimester 5 — DevOps Lab (Lab 8)
**Student:** Achindra Sharma — 2547105 — 4MCA A
**Application:** ShipPulse (from Lab 7), observed with Prometheus, Alertmanager and Grafana
**URLs:** Grafana `http://localhost:3000` · Prometheus `:9090` · Alertmanager `:9094` · alert-sink `:9096` · app `:8090`

---

## 1. 90-second pitch

> *"The Lab 8 task was to configure Prometheus monitoring, Alertmanager alerts and Grafana dashboards.*
>
> *I took ShipPulse, the service my Lab 7 pipelines deploy, and made it observable. It exposes RED metrics on `/metrics`, through a Prometheus client I wrote by hand so I understand the exposition format. kube-prometheus-stack runs on a 3-node kind cluster and scrapes it through a ServiceMonitor.*
>
> *Recording rules turn the counters into an SLO: 99 % of shipments succeed. The alerts follow Google's multi-window burn-rate pattern, so a 20-second blip does not page anyone, but a real outage pages within two minutes. Alertmanager routes critical alerts to on-call and warnings to team chat. It groups related alerts and inhibits symptoms, so one problem means one page. A Watchdog heartbeat acts as a dead man's switch for the alerting path itself.*
>
> *The rules and the routing are tested code: promtool and amtool run in GitHub Actions. The Grafana dashboard is provisioned from a ConfigMap.*
>
> *I don't trust any of it on configuration alone. A validation suite injects four real incidents and checks that the right person was notified, once, and that the resolve message arrived. The same thing runs end to end in CI on a fresh cluster."*

---

## 2. Live demo script (5 minutes)

```powershell
kubectl get pods -n monitoring; kubectl get pods -n shippulse -o wide
node scripts/inspect.js targets            # every scrape target up
node scripts/inspect.js slo                # availability, budget, burn rate, p95
curl.exe -s http://localhost:8090/metrics | Select-String "shippulse_http_requests_total"
npm run chaos -- errors 1                  # break it
```
1. In Grafana (`/d/shippulse-slo`), the burn rate crosses 14.4 and the error-ratio line goes red.
2. In Prometheus `/alerts`, FastBurn goes pending, then firing.
3. In alert-sink (`:9096`), the page arrives at `oncall-pager`.
4. In Alertmanager (`:9094`), the slow burn and the probe are suppressed (inhibited).

```powershell
node scripts/inspect.js alerts             # Prometheus state vs Alertmanager state (inhibited)
npm run chaos -- reset                     # resolve message arrives ~1-2 min later
npm run chaos -- latency 1500 0.2          # p95 alert -> team-chat; the mean stays low
npm run chaos -- outage                    # ShipPulseDown; white-box ratio goes blind; restore: npm run chaos -- restore
npm run check:monitoring                   # promtool + amtool tests
```

---

## 3. Numbers to remember

| Claim | Value |
| :--- | :--- |
| Stack | 27 targets up; 26 ShipPulse rules (24 + 2 shadow); 25 panels, 34/34 queries return data |
| Exact counting | 40 requests → counter +40 across 3 Pods |
| White vs black-box | 8.07 vs 7.93 shipments/s (healthy) |
| Incident A: 100 % failures | FastBurn fired 110 s → page at 111 s; 4 alerts firing → **1** page; resolved 85 s after the fix |
| Incident B: 20 % slow | p95 **2.09 s** vs mean **0.29 s**; team-chat at 119 s; naive average alert silent |
| CI e2e (fresh runner) | 19/19: page at 103 s, resolved 60 s after the fix |
| Tests | 22 unit tests, 10 promtool, 9 amtool route cases, kubeconform 13 objects |
| SLO maths | budget 1 %; page at 14.4x (5m AND 1m); ticket at 6x (30m AND 5m) |

## 4. Likely questions — short answers

| Question | Answer |
| :--- | :--- |
| Why pull, not push? | Prometheus owns the target list (from Kubernetes); `up == 0` itself becomes a signal |
| Counter vs gauge vs histogram? | only up (use `rate`) / up and down / buckets → percentiles across Pods |
| Why a histogram and not an average? | the mean hides the tail (0.29 s vs p95 2.09 s); buckets aggregate across Pods |
| What is cardinality? | each label combination = one series; raw URLs → unbounded. Fixed route labels |
| Recording rules, why? | precompute once, shared by alerts and dashboards; clear naming `level:metric:operation` |
| Why burn rate? | alert on how fast the budget is spent, not on a raw threshold; two windows = significant AND current |
| Why `for:`? | must stay true that long; filters spikes (state "pending") |
| Why `absent()`? | when every Pod is gone there are no series at all; ratios go blind |
| Grouping vs inhibition vs silence? | merge related alerts / a cause mutes its symptoms / a manual, time-boxed mute |
| Dead man's switch? | Watchdog always fires; no heartbeat = the alerting path is broken |
| How is the dashboard deployed? | ConfigMap `grafana_dashboard=1` → sidecar; JSON in git; UI editing off |
| How are rules tested? | promtool unit tests with synthetic series; amtool route tests; both in CI |
| What is a ServiceMonitor? | Operator CRD: which Services/ports/paths to scrape; owned by the app team |
| What did kind need changing? | etcd, scheduler, controller-manager and kube-proxy are not scrapeable → disabled, else permanent false alerts |

## 5. Honest limitations
- SLO windows are compressed for the lab (5m/1m and 30m/5m instead of 1h/5m and 6h/30m on 30 days).
- There is one Prometheus and one Alertmanager replica with no persistent volume. A restart loses history, silences and notification state.
- alert-sink stands in for PagerDuty and Slack. Delivery is proven to a webhook, not to a phone.
- The chaos endpoints are unauthenticated and enabled only by `CHAOS_ENABLED=1`, for the lab.
- Grafana allows anonymous read-only access so screenshots can be taken headlessly.
