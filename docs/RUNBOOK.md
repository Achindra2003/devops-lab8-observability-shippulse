# ShipPulse Runbook

Every ShipPulse alert carries a `runbook_url` pointing at its section here. An alert without a runbook only tells the person paged that something is wrong. The runbook tells them what to check first and how to make it stop.

**Service:** ShipPulse (`POST /api/ship`), namespace `shippulse`, 3 replicas.
**SLO:** 99 % of `POST /api/ship` requests succeed. The error budget is 1 %. The window is 30 minutes, compressed for the lab; production would use 30 days.
**Where to look:**

| What | Where |
| :--- | :--- |
| Dashboard | Grafana → *ShipPulse — SLO, RED metrics and alerting* (http://localhost:3000/d/shippulse-slo) |
| Alerts | http://localhost:9090/alerts |
| Routing and silences | http://localhost:9094 |
| Delivered notifications | http://localhost:9096 |

**Lab helpers:**
- `npm run chaos -- status` shows what chaos is injected into each Pod.
- `npm run chaos -- reset` removes it.

---

## ShipPulseDown
**Severity:** critical, sent to `oncall-pager`. While it fires, it inhibits every other ShipPulse alert.
**Meaning:** Prometheus has not scraped one healthy ShipPulse Pod for 30 s. Users cannot ship.

1. Run `kubectl -n shippulse get deploy,pods -o wide`. Check whether there are 0 replicas, or whether the Pods are `CrashLoopBackOff`, `ImagePullBackOff` or `Pending`.
2. If `replicas: 0`, someone scaled the service down. Run `kubectl -n shippulse scale deploy/shippulse --replicas=3`.
3. If the Pods are crashing, run `kubectl -n shippulse logs <pod> --previous`. If a bad image caused it, run `kubectl -n shippulse rollout undo deploy/shippulse`.
4. If the Pods are Running but the alert still fires, check the target in Prometheus → *Status → Targets* → `serviceMonitor/shippulse/shippulse`. A failed scrape there points to a NetworkPolicy, a port change or a `/metrics` error.

## ShipPulseErrorBudgetFastBurn
**Severity:** critical, sent to `oncall-pager`. While it fires, it inhibits SlowBurn and SyntheticProbeFailing.
**Meaning:** Over both the last 5 minutes and the last 1 minute, more than 14.4 % of shipments failed. That is 14.4x the budget, and if it keeps up the whole 30-minute budget is gone in about 2 minutes.

1. On the dashboard, open *Requests / s by route and status*. Check whether it is one status code (500) or everything.
2. Open the *Chaos: injected errors* stat. In the lab, a non-zero value means the failure is deliberate, so run `npm run chaos -- reset`.
3. Check whether it lines up with a deploy marker on the graphs. If it does, roll back with `kubectl -n shippulse rollout undo deploy/shippulse`.
4. Check the logs of the failing Pods with `kubectl -n shippulse logs -l app=shippulse --tail=50`. The 500 body says `carrier API timeout`.
5. The alert resolves on its own about 1 to 2 minutes after the errors stop, because the 1-minute window clears first.

## ShipPulseErrorBudgetSlowBurn
**Severity:** warning, sent to `team-chat`.
**Meaning:** Over both the last 30 minutes and the last 5 minutes, more than 6 % of shipments failed. This is not an emergency, but the budget will run out before the window ends.

1. Find the source the same way as for FastBurn. Low-rate errors are often a single bad Pod, so look at *Requests / s by route and status* by Pod in Explore: `sum by (pod) (rate(shippulse_http_requests_total{route="/api/ship",code=~"5.."}[5m]))`.
2. A single Pod that is clearly worse should be deleted. Its ReplicaSet replaces it.
3. Open a ticket with the budget spent, which is the *Error budget left* stat.

## ShipPulseHighLatencyP95
**Severity:** warning, sent to `team-chat`.
**Meaning:** The p95 latency of `POST /api/ship` has been above 500 ms for 1 minute.

1. On the dashboard, look at the *Latency distribution* heatmap. Check whether it is a separate slow band (some requests very slow) or a shift of everything (overload).
2. If everything shifted, check *CPU per Pod* and *Event-loop lag p99*. A saturated Pod points to scaling: `kubectl -n shippulse scale deploy/shippulse --replicas=5`.
3. If it is a separate band, a dependency is slow. In the lab, check *Chaos: injected latency* and run `npm run chaos -- reset`.

## ShipPulseSyntheticProbeFailing
**Severity:** critical, sent to `oncall-pager`. It is inhibited by ShipPulseDown and by FastBurn.
**Meaning:** More than half of the synthetic users' requests failed or got no answer for 1 minute. This is black-box: it fires even when ShipPulse cannot report anything itself.

1. If ShipPulseDown is not firing but this alert is, the service looks healthy from the inside while users cannot reach it. Check the Service and Endpoints with `kubectl -n shippulse get svc,endpointslices`, then DNS and NetworkPolicies.
2. Check the logs of the probe itself with `kubectl -n shippulse logs deploy/loadgen --tail=20`.

## ShipPulsePodRestarting
**Severity:** warning, sent to `team-chat`. All Pods are grouped into one notification.
**Meaning:** A ShipPulse container restarted more than once in 5 minutes.

1. Run `kubectl -n shippulse get pods` and look at the `RESTARTS` column.
2. Run `kubectl -n shippulse describe pod <pod>` and read the *Last State* reason: `OOMKilled` means raise the memory limit, and `Error` means read the logs.
3. Run `kubectl -n shippulse logs <pod> --previous`. In the lab, a crash from `POST /admin/crash` exits with code 1.

## ShipPulseReplicasUnavailable
**Severity:** warning, sent to `team-chat`.
**Meaning:** Fewer replicas than desired have been available for 2 minutes. The service still answers, but has less capacity and less redundancy.

1. Run `kubectl -n shippulse get pods -o wide` to find the Pods that are not Ready, and the node they are on.
2. If they are Pending, run `kubectl describe pod`. The usual cause is insufficient CPU or memory on the nodes, or a node that is `NotReady` (`kubectl get nodes`).

## Watchdog (dead man's switch)
**Receiver:** `deadmans-switch`, repeated every minute.
**Meaning:** Watchdog *always* fires. If its heartbeats stop arriving (the alert-sink banner shows **STALE**, or the *Dead man's switch* stat goes above 120 s), then Prometheus, Alertmanager or the network between them is broken, and **no other alert can reach anyone**.

1. Run `kubectl -n monitoring get pods` and check that Prometheus and Alertmanager are Running.
2. Check the Alertmanager logs for notify errors with `kubectl -n monitoring logs alertmanager-kps-kube-prometheus-stack-alertmanager-0 -c alertmanager --tail=50`.
3. In Prometheus, go to *Status → Runtime & Build Information* and check *Alertmanagers*. One endpoint should be listed.
