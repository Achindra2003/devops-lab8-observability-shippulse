# Lab 8 Concepts: Observability with Prometheus, Alertmanager and Grafana

## Monitoring vs observability
- **Monitoring** answers questions you knew to ask in advance: "is the error rate above 5 %?"
- **Observability** means the system emits enough data (metrics, logs, traces) to answer questions you did *not* plan for: "why are only shipments on Pod 2 slow since 14:02?"
- This lab covers **metrics**, the cheapest of the three: numbers sampled over time.

## The Prometheus data model
- A **time series** is a metric name plus a set of labels, e.g. `shippulse_http_requests_total{route="/api/ship", code="500", pod="shippulse-7d…"}`. Each distinct label combination is its own series.
- **Pull model:** Prometheus *scrapes* `GET /metrics` on every target every 15 s. The target only keeps counters in memory.
- **Metric types:**
  - **counter:** only goes up; you look at its `rate()`.
  - **gauge:** goes up and down.
  - **histogram:** counts of observations in cumulative buckets (`le="0.5"` = observations ≤ 0.5 s), plus `_sum` and `_count`.
- **Cardinality:** number of series = product of the distinct values of each label. Putting a raw URL or user id in a label creates unbounded series and takes Prometheus down. ShipPulse maps every URL to a fixed set of routes (`routeLabel()`).

## PromQL you need for this lab
| Expression | Meaning |
| :--- | :--- |
| `rate(x_total[5m])` | per-second increase averaged over 5 minutes (handles counter resets) |
| `sum by (namespace) (…)` | aggregate away the Pod dimension |
| `a / b` | ratio, e.g. errors / all requests |
| `histogram_quantile(0.95, sum by (le) (rate(x_bucket[1m])))` | p95 from histogram buckets |
| `absent(up{job="x"} == 1)` | returns 1 when *no* healthy target exists: the only way to alert on "nothing at all" |
| `ALERTS{alertstate="firing"}` | Prometheus' own series of active alerts |

## RED and USE
- **RED** (for services): **R**ate, **E**rrors, **D**uration. ShipPulse exposes exactly these per route.
- **USE** (for resources): **U**tilisation, **S**aturation, **E**rrors. Here these are CPU, memory and event-loop lag from cAdvisor and the app.

## SLI, SLO, error budget, burn rate
- **SLI:** the measured thing. Here: share of `POST /api/ship` requests that do not return 5xx.
- **SLO:** the target for the SLI. Here: 99 % over the window.
- **Error budget:** 1 − SLO = 1 % of requests may fail.
- **Burn rate:** error ratio ÷ budget. A burn rate of 1 uses the budget in exactly one window; 14.4 uses it 14.4x faster.
- **Multi-window, multi-burn-rate alerts** (Google SRE Workbook, ch. 5):
  - Page when the burn rate is above 14.4 on a long window AND on a short window.
  - The long window proves the problem is significant.
  - The short window makes the alert resolve quickly once it stops.

## Recording rules vs alerting rules
- **Recording rule:** precomputes an expression into a new series, e.g. `namespace:shippulse_ship_error_ratio:rate5m`. Dashboards and alerts then read one cheap series instead of recomputing.
- **Alerting rule:** an expression, plus `for:` (how long it must stay true), plus labels (severity, routing) and annotations (summary, runbook).
- **Alert states:**
  - **inactive:** the expression is false.
  - **pending:** the expression is true, but not yet for the whole `for:` duration.
  - **firing:** sent to Alertmanager.

## Alertmanager
| Concept | Here |
| :--- | :--- |
| **Routing tree** | labels decide the receiver: `severity=critical` → `oncall-pager`, `warning` → `team-chat` |
| **Grouping** | `group_by: [alertname, namespace]`: 2 crashing Pods → 1 notification with 2 alerts |
| **group_wait / group_interval / repeat_interval** | wait 10 s for siblings, batch updates every 30 s, remind every 4 h |
| **Inhibition** | while `ShipPulseDown` fires, symptom alerts are suppressed |
| **Silences** | time-boxed mutes created in the UI or API (e.g. during maintenance) |
| **send_resolved** | also notify when the problem is gone |
| **Dead man's switch** | the `Watchdog` alert always fires; if its notifications stop, the alerting path is broken |

## Grafana
- Grafana only **reads** from data sources; it stores dashboards, not metrics.
- **Provisioning:** dashboards and data sources loaded from files or ConfigMaps at start. They are version-controlled and reviewed like code, not clicked together. Here the sidecar loads every ConfigMap labelled `grafana_dashboard=1`.
- **Variables** (`$datasource`, `$namespace`) make one dashboard work for every environment.
- **Annotations** draw events (alerts firing, Pod restarts) as markers across all graphs.

## The Prometheus Operator
- It adds CRDs so monitoring is declared next to the app:
  - **ServiceMonitor:** what to scrape.
  - **PrometheusRule:** rules.
  - **Alertmanager** and **Prometheus:** the servers themselves.
- **kube-prometheus-stack** is the Helm chart that installs the Operator together with Prometheus, Alertmanager, Grafana, node-exporter, kube-state-metrics, and around 100 default rules and 25 dashboards for Kubernetes itself.

## White-box vs black-box
- **White-box:** the service reports on itself (`/metrics`). It is rich and detailed, but it goes silent when the service is down.
- **Black-box:** something outside acts like a user and records what happens. Here that is `loadgen` (synthetic requests). It sees outages the white-box view cannot report.
