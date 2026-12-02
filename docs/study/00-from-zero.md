# Lab 8 From Zero — Monitoring and Alerting, Explained Through ShipPulse

Task: *"Configure Prometheus monitoring, Alertmanager alerts and Grafana dashboards for application observability."*

This guide assumes you know **nothing** about monitoring. It builds each idea from the ground up, then walks through the lab: what was built, **why**, the **commands**, and the **outcome**. The real output is in `docs/evidence/`.

| Part | Topic |
| :--- | :--- |
| 1 | The problem monitoring solves |
| 2 | Metrics: what a number over time is |
| 3 | Prometheus: scraping, storing, querying |
| 4 | Asking good questions: RED, SLOs and error budgets |
| 5 | Alerts: rules, `for:`, burn rates |
| 6 | Alertmanager: who gets told, and how often |
| 7 | Grafana: seeing it |
| 8 | Running it on Kubernetes: the Operator and kube-prometheus-stack |
| 9 | The ShipPulse setup, piece by piece |
| 10 | An incident from first error to resolved message |
| 11 | How the lab was proven |
| 12 | Glossary |

---

## Part 1 — The problem monitoring solves

Without monitoring, users find out first. They complain, someone checks the logs, and by then the problem has been going on for an hour. There are also two quieter failures:
- the alerts you *do* have fire so often that everyone ignores them;
- the alerting system itself breaks, and nobody notices because "no alerts" looks like "all good".

Good monitoring answers three questions, in this order:
1. **Are users OK right now?** (SLO, burn rate)
2. **If not, who needs to know, and how urgently?** (alert routing)
3. **Why?** (dashboards: traffic, errors, latency, saturation)

## Part 2 — Metrics

A **metric** is a number measured repeatedly over time, e.g. "total requests served". Each measurement is a **sample** (timestamp, value). A metric name plus a set of **labels** identifies one **time series**:

```
shippulse_http_requests_total{route="/api/ship", code="201", pod="shippulse-abc"}  4211
shippulse_http_requests_total{route="/api/ship", code="500", pod="shippulse-abc"}    37
```

Three kinds matter:
- **Counter:** only goes up (requests, errors). You never care about its raw value. You care about how fast it grows, which is `rate()`.
- **Gauge:** goes up and down (memory in use, requests in flight).
- **Histogram:** counts observations into buckets: "how many requests took ≤ 50 ms, ≤ 100 ms, … ≤ 5 s". From the buckets you can compute percentiles later, even across many Pods.

Every distinct label combination is a separate series. Never put unbounded values (URLs with ids, user ids, emails) in labels. ShipPulse maps every URL to a small fixed set of route names.

## Part 3 — Prometheus

Prometheus is a time-series database plus a scraper plus a rule engine.

- **Scraping (pull):** every 15 s it calls `GET /metrics` on every target. The app just keeps its counters in memory and prints them as text when asked.
- **Service discovery:** on Kubernetes it asks the API which Pods exist, so new Pods are picked up automatically.
- **`up`:** for every target, Prometheus records `up=1` if the scrape worked and `0` if not. This gives health checking for free.
- **PromQL:** the query language.

```
rate(shippulse_http_requests_total[5m])                         # requests per second, per series
sum by (code) (rate(shippulse_http_requests_total[5m]))         # per status code, all Pods together
histogram_quantile(0.95, sum by (le) (rate(shippulse_http_request_duration_seconds_bucket[1m])))   # p95 latency
```

## Part 4 — Asking good questions

**RED** for every service:
- **R**ate: how many requests.
- **E**rrors: how many fail.
- **D**uration: how long they take, as **percentiles** (p95 = 95 % of requests are faster than this), never only the average.

**SLO (Service Level Objective):** a promise about user experience. ShipPulse's is *99 % of `POST /api/ship` requests succeed*.
- **Error budget:** the 1 % that may fail. Spending it is allowed; spending it fast is the emergency.
- **Burn rate:** how fast the budget is being spent. Burn 1 = exactly on budget. Burn 14.4 = 14.4x too fast. With 100 % failures the burn is 100.

## Part 5 — Alerts

An **alerting rule** is a PromQL expression plus:
- **`for:`** how long it must stay true, so it ignores spikes. Before that, the alert is *pending*.
- **labels** such as `severity: critical`, used for routing.
- **annotations** such as a summary, a description and a runbook link, for the human.

Naive: `error rate over 1 minute > 5 %`. This fires on every 20-second blip, then resolves, then fires again. That is called **flapping**.

Better, the **multi-window burn rate**: page when the burn rate is above 14.4 over **5 minutes AND 1 minute**. The long window proves the problem matters; the short window proves it is still happening, so the alert resolves quickly once fixed.

**Recording rules** precompute expressions (like the error ratio) into new series, so alerts and dashboards share one definition.

## Part 6 — Alertmanager

Prometheus decides *something is wrong*. Alertmanager decides *who hears about it and how*:
- **Routing:** labels decide the receiver: critical → on-call pager, warning → team chat.
- **Grouping:** alerts with the same `alertname` and namespace are sent together. Two crashing Pods produce one message.
- **Inhibition:** if *ShipPulseDown* fires, the "probe failing" alert is a symptom and is muted.
- **Silences:** manual mutes during maintenance.
- **Repeat and resolve:** remind every 4 h while firing, and send "resolved" when it is over.
- **Dead man's switch:** an alert called *Watchdog* always fires. If its messages stop arriving, the alerting system itself is broken.

## Part 7 — Grafana

Grafana draws graphs from Prometheus. It stores dashboards, not metrics. In this lab the dashboard is a JSON file in git, loaded automatically at start (**provisioning**). That makes it reviewable, and it cannot drift.

## Part 8 — On Kubernetes

The **Prometheus Operator** adds Kubernetes object types:
- `ServiceMonitor`: "scrape these Services";
- `PrometheusRule`: "load these rules";
- `Prometheus` and `Alertmanager`: the servers themselves.

**kube-prometheus-stack** is one Helm chart that installs the Operator with:
- Prometheus, Alertmanager and Grafana;
- **node-exporter** (machine metrics) and **kube-state-metrics** (Kubernetes object state, such as replicas and restarts);
- around 100 default rules and 25 default dashboards for Kubernetes itself.

## Part 9 — The ShipPulse setup

```powershell
npm run up      # kind cluster + kube-prometheus-stack + ShipPulse, loadgen, alert-sink + rules + dashboard
```
| Piece | Role |
| :--- | :--- |
| `server.js` + `metrics.js` | the service and its `/metrics` |
| `loadgen.js` | 10 synthetic users per second, the black-box view |
| `alert-sink.js` | fake pager / chat: records every notification |
| `monitoring/rules/*.yml` | recording rules + 7 alerts + 2 naive shadow alerts |
| `monitoring/alertmanager/alertmanager.yml` | routing tree, grouping, inhibition |
| `k8s/dashboards/shippulse-slo.json` | Grafana dashboard |

## Part 10 — One incident, end to end
```powershell
npm run chaos -- errors 1      # every shipment now fails
```
1. Prometheus scrapes rising `code="500"` counters.
2. The recording rules show the error ratio climbing to 100 %, and the burn rate shooting past 14.4.
3. `ShipPulseErrorBudgetFastBurn` goes pending, then firing after 1 minute. It took ~110 s from the first failure.
4. Alertmanager routes it (`critical`) to `oncall-pager`. alert-sink receives it at ~111 s.
5. The slow-burn and probe alerts fire too, but are **inhibited**: one page for one problem.
6. `npm run chaos -- reset`: the 1m window clears, and the **resolved** message arrives ~1–1.5 min later.

## Part 11 — How the lab was proven
- `npm test`: 22 unit tests.
- `npm run check:monitoring`: promtool rule tests, amtool route tests, dashboard lint, kubeconform.
- `npm run validate`: 4 real incidents, checking that the right person was notified, once, and that the resolve arrived.
- `npm run compare:naive`: naive alerting vs this design, measured.
- GitHub Actions: all of the above, plus an incident on a fresh cluster.

## Part 12 — Glossary
| Term | Meaning |
| :--- | :--- |
| scrape | Prometheus fetching `/metrics` from a target |
| target | one endpoint Prometheus scrapes (here: one Pod) |
| series | metric name + one label combination |
| cardinality | number of series; grows with every label value |
| `rate()` | per-second increase of a counter over a window |
| percentile (p95) | value below which 95 % of observations fall |
| SLI / SLO | what you measure / the target for it |
| error budget | 100 % − SLO |
| burn rate | error ratio ÷ error budget |
| pending / firing | condition true but `for:` not yet met / sent to Alertmanager |
| receiver | where Alertmanager sends notifications |
| inhibition | a firing alert mutes related alerts |
| silence | a manual, time-boxed mute |
| dead man's switch | an always-firing alert whose absence signals a broken pipeline |
| white-box / black-box | the service measuring itself / measuring from outside like a user |
| ServiceMonitor / PrometheusRule | Operator objects for scrape config / rules |
| provisioning | loading Grafana dashboards and data sources from files at start |
