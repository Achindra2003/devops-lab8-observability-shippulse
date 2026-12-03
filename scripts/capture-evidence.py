"""
Captures REAL evidence for the Lab 8 report.

Runs each command against the live system (kind cluster, Prometheus, Alertmanager, Grafana, alert-sink,
GitHub), stores the raw output in docs/evidence/*.txt and renders it as a terminal-style PNG in
docs/screenshots/. Browser figures are headless-Edge screenshots of the real UIs.
Nothing here is hand-written output: if a command fails, the failure is what gets rendered.

Steps 05 (validate, ~20 min) and 06 (compare:naive, ~20 min) are long: their raw output is produced by
  npm run validate      > docs/evidence/05-validate.txt
  npm run compare:naive > docs/evidence/06-naive-vs-production.txt
and only re-rendered here, unless their number is passed explicitly (then they are re-run).
Step 15 injects a real incident (errorRate=1) and screenshots the dashboard while it is firing.

Prerequisites: `npm run up`. Usage: python scripts/capture-evidence.py [step-number ...]
"""
import json
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.join(ROOT, "docs", "screenshots")
EVID = os.path.join(ROOT, "docs", "evidence")
os.makedirs(SHOTS, exist_ok=True)
os.makedirs(EVID, exist_ok=True)

BG, BAR, BORDER = (13, 17, 23), (22, 27, 34), (48, 54, 61)
WHITE, MUTED, GREEN, CYAN, RED, YELLOW = (230, 237, 243), (139, 148, 158), (63, 185, 80), (88, 166, 255), (248, 81, 73), (210, 153, 34)
MAX_COLS = 150

try:
    FONT = ImageFont.truetype("consola.ttf", 15)
    FONT_B = ImageFont.truetype("consolab.ttf", 15)
    FONT_T = ImageFont.truetype("segoeui.ttf", 13)
except OSError:
    FONT = FONT_B = FONT_T = ImageFont.load_default()


def colour(line):
    s = line.lstrip()
    if line.startswith("PS "):
        return CYAN, True
    if line.startswith("RESULT:"):
        a, b = line.split()[1].split("/")
        return (GREEN if a == b else RED), True
    if s.startswith(("PASS ", "ok ", "lint:", "SUCCESS", "Summary:", "routes:", "check:monitoring: all", "dashboard:")) or s == "# fail 0":
        return GREEN, False
    if s.startswith(("FAIL ", "FAILED")) or ("error" in line.lower() and "0 errors" not in line.lower() and "error ratio" not in line.lower()
                                             and "error budget" not in line.lower() and "errorrate" not in line.lower() and "errors:" not in line.lower()):
        return RED, False
    if "firing" in line or "suppressed" in line or "STALE" in line:
        return YELLOW, False
    if line.startswith("---") or line.startswith("    "):
        return MUTED, False
    return WHITE, False


def render(filename, title, lines):
    wrapped = []
    for ln in lines:
        ln = ln.expandtabs(4).rstrip().replace("✔", "ok").replace("ℹ", "#").replace("▶", ">").replace("…", "...")  # glyphs Consolas lacks
        wrapped.extend([ln[i:i + MAX_COLS] for i in range(0, max(len(ln), 1), MAX_COLS)])
    lh, pad, header = 20, 20, 36
    char_w = FONT.getlength("M")
    width = max(int(min(max(len(l) for l in wrapped), MAX_COLS) * char_w + pad * 2 + 10), 900)
    im = Image.new("RGB", (width, header + pad * 2 + lh * len(wrapped)), BG)
    d = ImageDraw.Draw(im)
    d.rectangle([(0, 0), (width, header)], fill=BAR)
    d.line([(0, header), (width, header)], fill=BORDER)
    for i, c in enumerate([(255, 95, 86), (255, 189, 46), (39, 201, 63)]):
        d.ellipse([(16 + i * 20, 12), (28 + i * 20, 24)], fill=c)
    d.text((90, 10), title, fill=MUTED, font=FONT_T)
    y = header + pad
    for ln in wrapped:
        col, bold = colour(ln)
        d.text((pad, y), ln, fill=col, font=FONT_B if bold else FONT)
        y += lh
    im.save(os.path.join(SHOTS, filename))
    print(f"  rendered {filename}")


def run(cmd, timeout=2400):
    p = subprocess.run(cmd, shell=True, cwd=ROOT, capture_output=True, text=True, timeout=timeout, encoding="utf-8", errors="replace")
    out = (p.stdout + p.stderr).replace("\r", "").rstrip("\n")
    return out.split("\n") if out else ["(no output)"]


ONLY = set(sys.argv[1:])


def capture(num, slug, title, commands, trim=None):
    if ONLY and num not in ONLY:
        return
    print(f"[{num}] {title}")
    lines = []
    for c in commands:
        lines.append(f"PS {os.path.basename(ROOT)}> {c}")
        lines.extend(run(c))
        lines.append("")
    if trim:
        lines = trim(lines)
    name = f"{num}-{slug}"
    with open(os.path.join(EVID, name + ".txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    render(name + ".png", title, lines)


def long_run(num, slug, title, command):
    """Re-render a long suite from its saved raw output; re-run it only when asked for by number."""
    path = os.path.join(EVID, f"{num}-{slug}.txt")
    if num in ONLY or (not ONLY and not os.path.exists(path)):
        capture(num, slug, title, [command])
    elif not ONLY or num in ONLY:
        print(f"[{num}] {title} (re-rendered from {os.path.basename(path)})")
        lines = open(path, encoding="utf-8").read().rstrip("\n").split("\n")
        if not lines[0].startswith("PS "):
            lines = [f"PS {os.path.basename(ROOT)}> {command}"] + lines
        render(f"{num}-{slug}.png", title, lines)


EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
KUBECONFIG = os.path.join(os.environ.get("TEMP", "."), "shippulse-obs-kubeconfig")
with open(KUBECONFIG, "w", encoding="utf-8") as f:
    f.write(subprocess.run("kind get kubeconfig --name shippulse-obs", shell=True, capture_output=True, text=True, check=True).stdout)
os.environ["KUBECONFIG"] = KUBECONFIG
REPO = "Achindra2003/devops-lab8-observability-shippulse"


def browser(num, slug, url, width=1400, height=900, budget=20000):
    if ONLY and num not in ONLY:
        return
    shot = os.path.join(SHOTS, f"{num}-{slug}.png")
    subprocess.run([EDGE, "--headless=new", "--disable-gpu", "--hide-scrollbars", f"--virtual-time-budget={budget}",
                    f"--window-size={width},{height}", f"--screenshot={shot}", url], timeout=240,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    print(f"  rendered {num}-{slug}.png")


def alert_state(name):
    q = urllib.parse.quote(f'ALERTS{{alertname="{name}",alertstate="firing"}}')
    with urllib.request.urlopen(f"http://localhost:9090/api/v1/query?query={q}", timeout=10) as r:
        return bool(json.load(r)["data"]["result"])


def metrics_excerpt(lines):
    keep = ("PS ", "# TYPE", "shippulse_http_requests_total", "shippulse_build_info", "shippulse_shipments_total", "shippulse_chaos",
            "nodejs_eventloop", "process_", 'le="0.05"', 'le="0.5"', 'le="+Inf"', "_sum{", "_count{", "shippulse_http_requests_in_flight")
    out = [l for l in lines if l.startswith(keep) and ("/api/ship" in l or "_bucket" not in l)]
    return out[:60]


def main():
    capture("01", "cluster-stack", "kind cluster (3 nodes) and kube-prometheus-stack 94.4.0 in namespace monitoring", [
        "kubectl get nodes -o wide",
        "helm list -n monitoring",
        "kubectl -n monitoring get pods,svc",
    ])
    capture("02", "app-metrics", "ShipPulse, its synthetic users and alert-sink; an excerpt of what Prometheus scrapes from /metrics", [
        "kubectl -n shippulse get deploy,pods,servicemonitor,prometheusrule -o wide",
        "curl.exe -s http://localhost:8090/metrics",
    ], trim=metrics_excerpt)
    capture("03", "static-gates", "Static gates: unit tests, lint, promtool rule tests, amtool route tests, dashboard lint, kubeconform", [
        "node --test --test-reporter=spec \"tests/*.test.js\"",
        "npm run lint",
        "node scripts/check-monitoring.js",
    ], trim=lambda ls: [l for l in ls if not l.startswith(("npm notice", ">")) and l.strip() != ""] )
    capture("04", "targets-rules", "Prometheus: every scrape target, and the ShipPulse rule groups loaded from the PrometheusRules", [
        "node scripts/inspect.js targets",
        "node scripts/inspect.js rules",
    ])
    long_run("05", "validate", "npm run validate (stack, exact counting, 4 real incidents: page, latency, crash loop, total outage)",
             "node scripts/validate-observability.js")
    long_run("06", "naive-vs-production", "npm run compare:naive (blips, tail latency, alert storm, broken alerting path)",
             "node scripts/compare-naive.js")
    capture("07", "alertmanager-routing", "Alertmanager: the routing tree it runs, and every notification alert-sink received", [
        "kubectl -n monitoring exec alertmanager-kps-kube-prometheus-stack-alertmanager-0 -c alertmanager -- amtool --alertmanager.url=http://localhost:9093 config routes",
        "node scripts/inspect.js sink",
    ])
    capture("08", "github-actions", "GitHub Actions: Observability CI (static gates in parallel, then e2e on a real kind cluster)", [
        f"gh run list -R {REPO} -L 6",
        f"gh run view -R {REPO} " + run(f"gh run list -R {REPO} -b main -s success -L 1 --json databaseId --jq .[0].databaseId")[0],
    ])
    capture("09", "slo-now", "The SLO right now, and every alert as Prometheus and Alertmanager see it", [
        "node scripts/inspect.js slo",
        "node scripts/inspect.js alerts",
    ])
    browser("10", "grafana-dashboard", "http://localhost:3000/d/shippulse-slo/shippulse?orgId=1&kiosk&from=now-1h&to=now", 1600, 2000, 40000)
    browser("11", "prometheus-alerts", "http://localhost:9090/alerts", 1400, 1100)
    browser("12", "alertmanager-ui", "http://localhost:9094/#/alerts", 1400, 800)
    browser("13", "alert-sink", "http://localhost:9096/", 1400, 1100, 3000)   # page meta-refreshes every 5 s: stay under it
    browser("14", "app", "http://localhost:8090/", 1100, 700)

    if not ONLY or "15" in ONLY:
        print("[15] live incident: errorRate=1 until the fast burn fires, then screenshot")
        run("node scripts/chaos.js errors 1")
        deadline = time.time() + 400
        while time.time() < deadline and not alert_state("ShipPulseErrorBudgetFastBurn"):
            time.sleep(10)
        time.sleep(60)    # let the notification land and the synthetic probe fire too
        browser("15", "grafana-incident", "http://localhost:3000/d/shippulse-slo/shippulse?orgId=1&kiosk&from=now-30m&to=now", 1600, 2000, 40000)
        browser("16", "prometheus-alerts-incident", "http://localhost:9090/alerts", 1400, 1300)
        capture("17", "incident-alerts", "During the incident: what fired in Prometheus, what Alertmanager suppressed, what reached a human", [
            "node scripts/inspect.js slo",
            "node scripts/inspect.js alerts",
            "node scripts/inspect.js sink",
        ])
        browser("18", "alert-sink-incident", "http://localhost:9096/", 1400, 900, 3000)
        run("node scripts/chaos.js reset")
    print("Done.")


if __name__ == "__main__":
    main()
