# Self-Learning Report: Production-Grade Observability with Prometheus, Alertmanager and Grafana

**Course:** MCA Trimester 5 — DevOps Lab (Lab 8)
**Student Name:** Achindra Sharma (2547105) — 4MCA A
**Application:** ShipPulse, the Lab 7 service, now made observable
**Context:** Prometheus monitoring, Alertmanager alerts and Grafana dashboards

---

## 1. Why go beyond the baseline?

The baseline prompt for Lab 8 is:
> *"Configure Prometheus monitoring, Alertmanager alerts and Grafana dashboards for application observability."*

A minimal submission does four things:
- runs `docker compose up` with Prometheus and Grafana;
- adds `prom-client` with its default metrics;
- writes one alert such as `rate(errors[1m]) > 0.05`, which sends an email;
- imports a community dashboard.

That shows the tools work. It does not answer the questions that matter once someone is woken up by an alert:
- Is this alert worth waking up for?
- Did anyone actually receive it?
- Why did ten alerts arrive for one problem?
- Why did nothing arrive when the whole service was down?
- Does the dashboard show real data, or a panel that says "No data" because a label changed?

Every initiative below answers one of these questions with an automated check against the live system: a 3-node kind cluster running kube-prometheus-stack 94.4.0, with Prometheus v3.16.0, Alertmanager v0.35.1 and Grafana 13.3.2.

---

## 2. Initiative 1 — Instrumentation written by hand, with cardinality under control
**Problem:** A metrics library hides what a scrape actually returns. A label holding raw URLs silently creates one time series per URL, and that eventually takes Prometheus down.

**Implemented:**
- `metrics.js` (~120 lines) renders counters, gauges and histograms in exposition format 0.0.4. It handles cumulative buckets with `+Inf`, `_sum` and `_count`, escapes label values, and rejects negative counter increments, unknown labels and duplicate names.
- Route labels come from a fixed set (`routeLabel()`): unknown URLs become `other`.

**Proven:**
- 5 unit tests pin the exact text format.
- An app test feeds random URLs and checks they all map to `other`.
- `validate` sends 40 requests through the Service and checks the counter rises by **exactly 40** across 3 Pods.

## 3. Initiative 2 — An SLO with multi-window, multi-burn-rate alerts
**Problem:** A fixed threshold either pages on every blip or, with a long `for:`, pages late.

**Implemented:**
- SLO: 99 % of `POST /api/ship` succeed.
- Recording rules compute:
  - error ratios over 1m, 5m and 30m;
  - burn rates;
  - the remaining budget;
  - p50, p95, p99 and the mean.
- Alerts (Google SRE Workbook ch. 5, with windows time-compressed for a lab session):
  - **page** when the burn rate is above 14.4 over 5m AND 1m;
  - **ticket** when it is above 6 over 30m AND 5m.

**Proven:**
- promtool tests: the fast burn pages, a slow 8 % burn opens a ticket, and a 30-second blip pages nobody.
- Live, in incident A: the page fired after **110 s** and its resolve message arrived **85 s** after the fix.

## 4. Initiative 3 — Rules and routing are tested code
**Problem:** A typo in an alert expression or a routing matcher fails silently. Nobody finds out until the real incident.

**Implemented:**
- `npm run check:monitoring` runs promtool and amtool from the **same image versions the cluster runs**:
  - `promtool check rules` and 9 `promtool test rules` cases (synthetic series in, expected alerts with exact labels and annotations out);
  - `amtool check-config`;
  - 9 route tests (labels → receiver);
  - dashboard lint;
  - kubeconform of the manifests, including the CRD objects.
- GitHub Actions runs the same commands on every push.

**Proven:** CI shows 6 parallel static jobs green, then an e2e job.

## 5. Initiative 4 — Delivery is proven, not assumed
**Problem:** "The alert fired in Prometheus" is not "a person was told".

**Implemented:** `alert-sink`, a webhook receiver that records every notification: receiver, status and the alerts it carried.

**Proven:** The validation suite asserts, for every incident:
- that the right receiver got the alert, and when;
- that the wrong receiver did not;
- that the resolve message arrived.

## 6. Initiative 5 — One page per problem: routing, grouping, inhibition
**Problem:** One outage triggers several alerts, and each one notifying produces an alert storm.

**Implemented:**
- Routing by severity: critical → `oncall-pager`, warning → `team-chat`.
- `group_by: [alertname, namespace]`.
- Three inhibition rules:
  - `ShipPulseDown` mutes every other ShipPulse alert;
  - the fast burn mutes the slow burn and the synthetic probe;
  - critical mutes warning for the same alert.

**Proven:** In incident A, **4 alerts were firing** and **1 notification** reached a person; Alertmanager reported `inhibitedBy` for the slow burn and the probe. Incident C checks that two crashing Pods produce one grouped notification.

**A subtlety found by measuring:** inhibition lasts only while the source alert fires. In one run, `ShipPulseDown` resolved and, 15 s later, the black-box probe (whose 1-minute window still contained the outage) paged on-call for an outage that was already over. Fix: `keep_firing_for: 1m` on `ShipPulseDown`, so the cause outlives its symptoms. promtool test 10 pins it.

**A second race, found by `compare:naive`:** in a full outage, the black-box probe paged 15 s *before* `ShipPulseErrorBudgetFastBurn` fired, so the inhibition did not exist yet: 2 pages for one outage. Both alerts had `for: 1m`, but the probe's 1-minute ratio crosses its threshold sooner than the 5-minute burn rate. Fix: `for: 2m` on the probe, so the cause always fires first. A promtool case (probe still pending at 7m) fails on the old rule and passes on the new one. Trade-off: a failure only the probe can see now pages 1 minute later.

## 7. Initiative 6 — White-box and black-box together
**Problem:** When the service is completely down, its own metrics vanish, and so does every ratio computed from them.

**Implemented:**
- `ShipPulseDown` uses `absent(up{job="shippulse"} == 1)`.
- The synthetic users (`loadgen`) export what they experienced, including `unreachable`, and `ShipPulseSyntheticProbeFailing` alerts on it.

**Proven:**
- When healthy, white-box and black-box agree (8.07 vs 7.93 shipments/s).
- In incident D (scaled to 0), the error-ratio query returns *no data* and the SLO alert stays inactive. `ShipPulseDown` pages, and the probe alert fires but is inhibited.

## 8. Initiative 7 — A dead man's switch
**Problem:** If Alertmanager, or the path to it, breaks, there are no alerts, which looks exactly like a healthy system.

**Implemented:**
- The always-firing `Watchdog` is routed to `deadmans-switch` every minute.
- alert-sink marks the heartbeat STALE after 120 s.
- The dashboard shows the heartbeat's age.

**Proven:** compare:naive experiment 4 scales Alertmanager to 0 during an outage. Prometheus fired and nobody was paged, but the heartbeat went stale. After the restore, the delayed page arrived. *(Numbers: see the evidence file.)*

## 9. Initiative 8 — Dashboards as code, and checked
**Problem:** Dashboards built by clicking drift, cannot be reviewed, and break quietly. A panel that says "No data" looks just like a quiet period.

**Implemented:**
- `k8s/dashboards/shippulse-slo.json` is deployed as a ConfigMap that Grafana's sidecar loads; editing in the UI is disabled.
- It has a datasource variable, stable uid, 25 panels, and annotations for alerts and Pod restarts.

**Proven:**
- A static lint checks for a uid, unique ids and datasource variables.
- Live, all **34/34** panel queries run against Prometheus and return data.

## 10. Initiative 9 — Naive alerts in shadow mode, measured side by side
**Implemented:**
- Two naive rules (a raw 1m threshold with no `for:`, and an average-latency alert) run next to the real ones.
- They are labelled `team=naive` and routed to their own inbox, so they never page anyone, but see exactly the same incidents.

**Proven:** `npm run compare:naive`:
- four 20 s blips: naive flaps 4 times (8 notifications); burn-rate alerts never page (peak 12.0x < 14.4x), and open one slow-burn ticket, because about 11 % of shipments really failed;
- 15 % of requests at 1.5 s: the mean stays at 0.228 s, under the threshold, while p95 is 1.95 s and fires;
- alert storm: 4 alerts firing → 1 page;
- Alertmanager down: Prometheus fires and 0 pages arrive; the heartbeat goes stale (176 s) and the delayed page lands 72 s after the restore.

## 11. Initiative 10 — Runbooks and a demo-able failure toolkit
- Every alert has a `runbook_url` pointing to a section of `docs/RUNBOOK.md`. Each section says what the alert means, what to check first, and the exact commands.
- `npm run chaos -- errors|latency|crash|outage|reset` and `node scripts/inspect.js slo|targets|rules|alerts|sink` make every behaviour reproducible in a viva.

## 12. Summary
| Question | Naive answer | ShipPulse answer | Evidence |
| :--- | :--- | :--- | :--- |
| Are the numbers right? | trust the library | exact count check (40 → 40) | validate §2 |
| Is it worth a page? | raw threshold | burn rate on two windows | promtool test 4, compare exp. 1 |
| Did anyone get it? | "it fired" | recorded delivery, receiver, timing, resolve | validate §3–6 |
| One problem, how many pages? | one per alert | 4 firing → 1 page | validate §3 |
| Service fully down? | ratio alerts go blind | `absent()` + black-box probe | validate §6 |
| Alerting itself broken? | silence | dead man's switch goes stale | compare exp. 4 |
| Dashboard correct? | looks fine | 34/34 queries return data | validate §1 |
| Rules correct? | find out in production | promtool/amtool tests in CI | check:monitoring, CI |
