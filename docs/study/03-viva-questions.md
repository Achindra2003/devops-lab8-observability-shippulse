# 03 — Viva Questions & Answers

## Observability basics
**Q: What is the difference between monitoring and observability?**
Monitoring checks for failures you predicted ("error rate above X"). Observability means the system emits enough data that you can ask new questions after the fact ("why is only Pod 2 slow since 14:02?"). Its three signals are metrics, logs and traces; this lab does metrics.

**Q: What are RED and USE?**
- RED is for services: **R**ate, **E**rrors, **D**uration. ShipPulse exports all three per route.
- USE is for resources: **U**tilisation, **S**aturation, **E**rrors. Here that is CPU and memory per Pod (cAdvisor) and event-loop lag.

**Q: White-box vs black-box monitoring?**
- White-box is the service reporting on itself (`/metrics`). It is detailed, but it vanishes when the service is down.
- Black-box is an outside client acting like a user (`loadgen`). Incident D shows why both are needed: with ShipPulse scaled to 0, the error-ratio alert had no data and stayed silent. `ShipPulseDown` (`absent()`) and the synthetic probe still caught the outage.

## Prometheus
**Q: Pull or push? Why pull?**
Pull: Prometheus scrapes `GET /metrics` every 15 s. Pulling gives Prometheus the target list (from Kubernetes service discovery), so "the target is down" becomes a signal in itself (`up == 0`). The app only keeps counters in memory and does not need to know where Prometheus is.

**Q: Explain counter, gauge and histogram.**
- **Counter:** only goes up (requests, shipments); you read it with `rate()`.
- **Gauge:** goes up and down (in-flight requests, memory).
- **Histogram:** cumulative buckets (`le="0.5"` = observations ≤ 0.5 s) plus `_sum` and `_count`. Percentiles are computed later with `histogram_quantile`, aggregated across Pods.

**Q: Why not just compute p95 inside the app (a summary)?**
Percentiles cannot be averaged across Pods. The p95 of 3 Pods is not the mean of their p95s. Histogram buckets *can* be summed across Pods, then turned into a percentile.

**Q: What is cardinality and how did you control it?**
Every distinct label combination is a separate series. A label holding raw URLs or user ids creates unbounded series and runs Prometheus out of memory. `routeLabel()` maps every URL to a fixed set of routes plus `static` or `other`; a unit test feeds random URLs and checks they all become `other`.

**Q: Why write `metrics.js` instead of using `prom-client`?**
To learn the exposition format: what `# HELP` and `# TYPE` lines mean, cumulative buckets, `+Inf`, label escaping, and why counters must never go down. It also keeps the app zero-dependency, as in Labs 5 to 7. Unit tests pin the exact output format.

**Q: What does `rate()` do with a restarted Pod?**
A counter reset (the value drops back to 0) is detected and treated as a continuation, so a restart does not show up as a negative rate.

**Q: What is a ServiceMonitor?**
A Prometheus Operator CRD: "scrape every Pod behind Services labelled `app: shippulse`, port `http`, path `/metrics`, every 15 s". The Operator turns it into Prometheus scrape config. The app team owns it in its own namespace, which is why `serviceMonitorSelectorNilUsesHelmValues: false` is set.

## Rules and SLOs
**Q: Recording rule vs alerting rule?**
- A recording rule precomputes an expression into a new series, e.g. `namespace:shippulse_ship_error_ratio:rate5m`. It is cheap to read repeatedly and is shared by alerts and dashboards.
- An alerting rule fires when its expression returns results for the `for:` duration. It carries labels (used for routing) and annotations (summary, runbook).

**Q: Define SLI, SLO, error budget and burn rate with your numbers.**
- **SLI:** share of `POST /api/ship` requests that are not 5xx.
- **SLO:** 99 %.
- **Error budget:** 1 %.
- **Burn rate:** error ratio ÷ 1 %. With 100 % failures the burn rate is 100x.

**Q: Why multi-window, multi-burn-rate alerts?**
A single threshold is either too sensitive or too slow:
- It pages on a 20-second blip (the naive alert flapped in compare:naive).
- Or, with a long `for:`, it pages late.

The fix:
- Page only if the burn rate is above 14.4 over a long window (the burn is significant) AND a short window (it is still happening). The short window also makes the alert resolve quickly once fixed.
- A second pair (6x over 30m and 5m) catches slow burns as a ticket, not a page.

**Q: Your windows are 5m/1m and 30m/5m. Is that what Google uses?**
No. Google uses 1h/5m and 6h/30m with a 30-day SLO. The lab compresses time so incidents resolve within a session. This is stated in the rule file and listed as a limitation.

**Q: What does `for:` do? What is "pending"?**
The expression must stay true for that long before the alert fires. Until then the alert is *pending*, which filters short spikes. `ShipPulsePodRestarting` has no `for:` because restarts are already an accumulated count.

**Q: Why the `or 0 * requests` trick in the error-ratio rules?**
The 5xx series only exists after the first 5xx. Without the trick, a perfectly healthy service would have "no data" as its error ratio, and the dashboard would show blank instead of 0 %. promtool test 1 checks that the ratio is exactly 0.

**Q: Why `absent()` for ShipPulseDown?**
When every Pod is gone, there are no `up` series for them at all, so `up == 0` returns nothing. `absent(up{job="shippulse"} == 1)` returns 1 exactly when no healthy target exists.

**Q: How did you test alert rules without breaking production?**
`promtool test rules` feeds synthetic time series and asserts which alerts fire, with which labels and annotations. There are 9 cases, including a blip (naive alert fires, burn-rate alert does not) and a slow tail (average alert silent, p95 alert fires). They run on every push in GitHub Actions.

## Alertmanager
**Q: Why does Alertmanager exist? Prometheus already knows the alerts.**
Prometheus decides *what* is wrong. Alertmanager decides *who* hears about it, *how often* and *what to suppress*: routing, grouping, inhibition, silences, repeat and resolve notifications, and de-duplication across Prometheus replicas.

**Q: Walk through your routing tree.**
1. `Watchdog` → `deadmans-switch`, every minute.
2. `InfoInhibitor` → `blackhole`.
3. `team=naive` → `naive-inbox` (shadow alerts).
4. `service=shippulse`:
   - `critical` → `oncall-pager`;
   - `warning` → `team-chat`;
   - anything else from ShipPulse → `team-chat`.
5. Everything else → `platform-inbox`.

Nine amtool route tests check this.

**Q: group_wait, group_interval, repeat_interval?**
- **group_wait (10 s):** after the first alert of a new group, wait for siblings so they go out in one message. In incident C, 2 crashing Pods produced 1 notification.
- **group_interval (30 s):** how often changes to an already-notified group are sent.
- **repeat_interval (4 h):** reminder while an alert is still firing.

**Q: What is inhibition? Show an example.**
A firing source alert mutes matching target alerts. In incident A, 4 alerts fired: fast burn, slow burn, synthetic probe and the naive shadow alert. The slow burn and the probe were inhibited by the fast burn, and the naive alert went to its shadow inbox, so on-call got 1 page. While `ShipPulseDown` fires, it inhibits every other ShipPulse alert.

**Q: Inhibition vs silence?**
- Inhibition is automatic and rule-based (one alert mutes others).
- A silence is a manual, time-boxed mute created by a person, e.g. during planned maintenance.

**Q: What is a dead man's switch and why do you need one?**
`Watchdog` always fires; its notification arrives every minute. If the notifications stop, Prometheus, Alertmanager or the path between them is broken. Without this, "no alerts" looks exactly like "everything is fine". compare:naive experiment 4 stops Alertmanager during an outage: nobody is paged, but the heartbeat goes stale and that is detected.

**Q: How do you know an alert was delivered and not only fired?**
`alert-sink` records every webhook call. The validation suite asserts, for each incident:
- which receiver got the alert, and how long after the failure began;
- that the wrong receiver did not get it;
- that the resolve message arrived.

## Grafana
**Q: How is the dashboard deployed?**
As code. `k8s/dashboards/shippulse-slo.json` goes into a ConfigMap labelled `grafana_dashboard=1` (kustomize configMapGenerator). Grafana's sidecar watches all namespaces and loads it. Editing in the UI is disabled; changes go through git.

**Q: How do you know the dashboard is correct?**
- **Statically:** `dashboard-lint.js` checks for a stable uid, unique panel ids and datasource variables, because a fixed uid breaks in other Grafana instances.
- **Live:** the validation suite runs all 34 panel queries against Prometheus and fails if any returns no data.

**Q: Why does the dashboard show the mean next to percentiles?**
To show that the mean hides the tail. With 15 % of requests at 1.5 s the mean stays under 500 ms, while p95/p99 are above 1.5 s.

## Operations and limits
**Q: What are the limitations?**
- Time-compressed SLO windows.
- One Prometheus and one Alertmanager replica, with no persistent storage: a restart loses history and silences.
- alert-sink stands in for PagerDuty and Slack.
- Chaos endpoints are unauthenticated (lab only, behind `CHAOS_ENABLED=1`).
- Grafana allows anonymous read-only access, for screenshots.
