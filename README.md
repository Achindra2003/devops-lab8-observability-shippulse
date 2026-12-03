# ShipPulse Observability: Prometheus, Alertmanager and Grafana
[![Observability CI](https://github.com/Achindra2003/devops-lab8-observability-shippulse/actions/workflows/observability-ci.yml/badge.svg)](https://github.com/Achindra2003/devops-lab8-observability-shippulse/actions/workflows/observability-ci.yml)
[![Prometheus](https://img.shields.io/badge/Prometheus-v3.16.0-e6522c?style=flat&logo=prometheus&logoColor=white)](#)
[![Alertmanager](https://img.shields.io/badge/Alertmanager-v0.35.1-e6522c?style=flat&logo=prometheus&logoColor=white)](#)
[![Grafana](https://img.shields.io/badge/Grafana-13.3.2-f46800?style=flat&logo=grafana&logoColor=white)](#)
[![Kubernetes](https://img.shields.io/badge/Kubernetes-v1.32%20kind%203--node-326ce5?style=flat&logo=kubernetes&logoColor=white)](#)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](#)

> **DevOps Lab 8:** Configure Prometheus monitoring, Alertmanager alerts and Grafana dashboards for application observability.
> **Course:** MCA Trimester 5 — DevOps Lab
> **Student:** Achindra Sharma (2547105) — 4MCA A
> **Builds on Lab 7:** [ShipPulse CI/CD](https://github.com/Achindra2003/devops-lab7-cicd-shippulse). Lab 7 shipped the service; Lab 8 observes it.
> **Local URLs (kind):**
> - app http://localhost:8090
> - Grafana http://localhost:3000
> - Prometheus http://localhost:9090
> - Alertmanager http://localhost:9094
> - alert-sink http://localhost:9096

---

## 1. What this is

ShipPulse is a zero-dependency Node.js shipping service. For this lab it was made **observable**:

- **`/metrics`** is written by hand in the Prometheus text format (`metrics.js`, no client library). It exposes:
  - RED metrics per route: request counter, latency histogram, in-flight gauge;
  - a business counter (shipments ok/failed);
  - build info, process CPU and memory, event-loop lag;
  - the chaos currently injected.
- **Prometheus** comes from kube-prometheus-stack (Prometheus Operator). It scrapes ShipPulse through a **ServiceMonitor**.
- **Recording rules** turn the raw counters into an **SLO**: 99 % of `POST /api/ship` succeed. They compute error ratios, burn rates, the remaining error budget and p50/p95/p99 latency.
- **Alerting rules** use the multi-window, multi-burn-rate pattern from the Google SRE Workbook. They add a white-box `absent()` outage alert, a black-box synthetic-probe alert, plus latency, crash-loop and replica alerts. Every alert has a **runbook** ([`docs/RUNBOOK.md`](docs/RUNBOOK.md)).
- **Alertmanager** runs a routing tree that is version-controlled and unit-tested:
  - critical alerts go to `oncall-pager`, warnings to `team-chat`;
  - grouping, plus **inhibition** so one problem produces one page;
  - a **dead man's switch** (Watchdog to `deadmans-switch`);
  - naive alerts in **shadow mode**.
- **Grafana** gets a dashboard provisioned from a ConfigMap. It has 25 panels: SLO stats, burn rate, mean vs percentiles, a latency heatmap, white-box vs black-box, saturation and delivered notifications. Alerts and Pod restarts are drawn as annotations.
- **alert-sink** is a webhook receiver that records every notification. Its job is to prove an alert was *delivered* to the right receiver and later *resolved*, not just that it fired.
- **loadgen** sends steady synthetic traffic and is the **black-box** view: it still reports when the service itself cannot.

## 2. Architecture

```mermaid
graph LR
    LG[loadgen<br/>synthetic users<br/>black-box /metrics] -->|POST /api/ship 10 req/s| SVC[ShipPulse x3<br/>/metrics white-box]
    subgraph monitoring [namespace monitoring — kube-prometheus-stack 94.4.0]
        P[(Prometheus v3.16.0<br/>recording + alerting rules)]
        AM[Alertmanager v0.35.1<br/>routing · grouping · inhibition]
        G[Grafana 13.3.2<br/>provisioned dashboard]
        KSM[kube-state-metrics] & NE[node-exporter x3]
    end
    P -->|ServiceMonitor scrape 15 s| SVC
    P --> LG
    P --> KSM & NE
    P -->|firing alerts| AM
    G -->|PromQL| P
    AM -->|critical| PG[oncall-pager]
    AM -->|warning| TC[team-chat]
    AM -->|Watchdog every 1 m| DM[deadmans-switch]
    AM -->|team=naive| NI[naive-inbox]
    PG & TC & DM & NI --- SINK[alert-sink<br/>records every delivery]
```

## 3. Measured so far (`npm run validate`)

| Claim | Measured |
| :--- | :--- |
| Every target scraped | 27 targets, all up; 3/3 ShipPulse Pods |
| Instrumentation is exact | 40 requests sent → counter delta exactly 40 |
| White-box agrees with black-box | 8.07 vs 7.93 shipments/s |
| Every dashboard query has data | 34/34 PromQL queries answered |
| 100 % failures → page | FastBurn fired after 110 s; `oncall-pager` notified at 111 s; team chat not notified |
| One page for one problem | 4 alerts firing (fast burn, slow burn, synthetic probe, naive shadow) → **1** notification; the rest inhibited |
| Resolve notification | arrived 85 s after the fix |
| Rule unit tests | 10 promtool tests (healthy, fast burn, slow burn, blip, tail latency, outage, black-box, crash loop, replicas) |
| Routing tests | 9/9 amtool cases (labels → receiver) |

Naive vs production (`npm run compare:naive`, 9/9, `docs/evidence/06-naive-vs-production.txt`):

| Experiment | Naive | This design |
| :--- | :--- | :--- |
| four 20 s error blips | fires 4 times, 8 notifications | 0 pages (peak burn 12.0x < 14.4x), 1 slow-burn ticket |
| 15 % of requests at 1.5 s | mean 0.228 s → silent | p95 1.95 s → fires |
| full outage | 4 alerts firing | 1 page |
| Alertmanager down | 0 pages, looks healthy | heartbeat stale at 176 s; delayed page 72 s after restore |

## 4. Quick start

Prerequisites: Docker Desktop (≥ 6 GB), kind, kubectl, Helm 3, Node.js 22.

```powershell
npm test                    # 22 unit tests (metrics format, chaos, alert-sink)
npm run check:monitoring    # promtool check + test, amtool check + route tests, dashboard lint, kubeconform
npm run up                  # kind cluster + kube-prometheus-stack + ShipPulse (first run ~5 min)
npm run validate            # ~20 min: stack checks + 4 real incidents (page, latency, crash loop, total outage)
npm run compare:naive       # ~20 min: naive alerting vs this design, measured
npm run chaos -- errors 0.5 # live demo: break it and watch Grafana / alert-sink (reset: npm run chaos -- reset)
node scripts/inspect.js slo # SLO, burn rate and latency right now (also: targets | rules | alerts | sink)
npm run down                # delete the cluster
```

The Grafana admin password is generated into the git-ignored `.env`. Anonymous visitors get read-only Viewer access.

## 5. Repository layout

```
server.js, metrics.js        the service and its hand-written Prometheus client
loadgen.js, alert-sink.js    synthetic users (black-box) and the webhook inbox (same image)
k8s/                         kind config, app + loadgen + alert-sink, ServiceMonitors, dashboard ConfigMap
k8s/dashboards/              shippulse-slo.json (Grafana dashboard as code)
monitoring/values.yaml       kube-prometheus-stack values (kind-specific switches explained inline)
monitoring/rules/            recording + alerting rules (plain files, wrapped into PrometheusRules by scripts/rules.js)
monitoring/tests/            promtool unit tests
monitoring/alertmanager/     routing tree + amtool route-test cases
scripts/                     up, check-monitoring, validate-observability, compare-naive, chaos, inspect, evidence, PDF
.github/workflows/           Observability CI: static gates in parallel, then e2e on a real kind cluster
docs/                        RUNBOOK.md, study/, evidence/, screenshots/
```
