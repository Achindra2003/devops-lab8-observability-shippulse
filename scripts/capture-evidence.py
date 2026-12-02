"""
Captures REAL evidence for the Lab 7 report.

Runs each command against the live system (kind cluster, Jenkins, GitHub, Render), stores the raw
output in docs/evidence/*.txt and renders it as a terminal-style PNG in docs/screenshots/.
Nothing here is hand-written output: if a command fails, the failure is what gets rendered.
Browser screenshots of the Jenkins / GitHub / Render UIs are in docs/screenshots/browser/.

Prerequisites: `npm run cluster:up`, `npm run jenkins:up`, a finished GitHub Actions run on main.
NOTE: step 07 runs validate-jenkins, which triggers 4 real Jenkins builds and redeploys both environments.
Usage: python scripts/capture-evidence.py [step-number ...]
"""
import os
import subprocess
import sys
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.join(ROOT, "docs", "screenshots")
EVID = os.path.join(ROOT, "docs", "evidence")
os.makedirs(SHOTS, exist_ok=True)
os.makedirs(EVID, exist_ok=True)

BG, BAR, BORDER = (13, 17, 23), (22, 27, 34), (48, 54, 61)
WHITE, MUTED, GREEN, CYAN, RED = (230, 237, 243), (139, 148, 158), (63, 185, 80), (88, 166, 255), (248, 81, 73)
MAX_COLS = 150

try:
    FONT = ImageFont.truetype("consola.ttf", 15)
    FONT_B = ImageFont.truetype("consolab.ttf", 15)
    FONT_T = ImageFont.truetype("segoeui.ttf", 13)
except OSError:
    FONT = FONT_B = FONT_T = ImageFont.load_default()


def colour(line):
    if line.startswith("PS "):
        return CYAN, True
    if line.lstrip().startswith(("PASS ", "ok ", "lint:", "hadolint:", "Summary:")) or line == "# fail 0" or "verify: OK" in line or "smoke: OK" in line:
        return GREEN, False
    if line.startswith("RESULT:"):
        a, b = line.split()[1].split("/")
        return (GREEN if a == b else RED), True
    if line.startswith("FAIL ") or "FAILED" in line or "error" in line.lower() and "0 errors" not in line.lower():
        return RED, False
    if line.startswith("---") or line.startswith("    "):
        return MUTED, False
    return WHITE, False


def render(filename, title, lines):
    wrapped = []
    for ln in lines:
        ln = ln.expandtabs(4).rstrip().replace("✔", "ok").replace("ℹ", "#").replace("▶", ">")  # glyphs Consolas lacks
        wrapped.extend([ln[i:i + MAX_COLS] for i in range(0, max(len(ln), 1), MAX_COLS)])
    lh, pad, header = 20, 20, 36
    char_w = FONT.getlength("M")
    width = int(min(max(len(l) for l in wrapped), MAX_COLS) * char_w + pad * 2 + 10)
    width = max(width, 900)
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


def run(cmd, timeout=1500):
    """Run a command line, return its output lines."""
    p = subprocess.run(cmd, shell=True, cwd=ROOT, capture_output=True, text=True, timeout=timeout, encoding="utf-8", errors="replace")
    out = (p.stdout + p.stderr).replace("\r", "").rstrip("\n")
    return out.split("\n") if out else ["(no output)"]


ONLY = set(sys.argv[1:])   # e.g. `03 07` re-captures just those steps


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


EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
# Every kubectl call goes to the shippulse cluster, whatever the current context is (same idea as scripts/lib.js).
KUBECONFIG = os.path.join(os.environ.get("TEMP", "."), "shippulse-kubeconfig")
with open(KUBECONFIG, "w", encoding="utf-8") as f:
    f.write(subprocess.run("kind get kubeconfig --name shippulse", shell=True, capture_output=True, text=True, check=True).stdout)
os.environ["KUBECONFIG"] = KUBECONFIG
WS = "docker exec -w /var/jenkins_home/workspace/shippulse shippulse-jenkins"
REPO = "Achindra2003/devops-lab7-cicd-shippulse"


def dashboard(num, slug, url, height=560):
    if ONLY and num not in ONLY:
        return
    shot = os.path.join(SHOTS, f"{num}-{slug}.png")
    subprocess.run([EDGE, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--virtual-time-budget=90000",
                    f"--window-size=1200,{height}", f"--screenshot={shot}", url], timeout=180)
    print(f"  rendered {num}-{slug}.png")


def main():
    capture("01", "cluster-registry", "kind cluster (1 control-plane + 2 workers) and the local image registry", [
        "kubectl get nodes -o wide",
        "docker ps --filter name=kind-registry --filter name=shippulse --format \"table {{.Names}}\t{{.Image}}\t{{.Ports}}\"",
    ])
    capture("02", "jenkins-as-code", "Jenkins controller: image with every pipeline tool baked in, configured by JCasC", [
        "docker exec shippulse-jenkins sh -c \"java -jar /usr/share/jenkins/jenkins.war --version; docker --version; node --version; kubectl version --client | head -1; hadolint --version; kubeconform -v\"",
        "docker exec shippulse-jenkins grep -c \"\" /var/jenkins_home/casc/jenkins.yaml",
        "docker exec shippulse-jenkins ls /var/jenkins_home/jobs",
    ])
    capture("03", "quality-gates", "The four quality gates, run where Jenkins runs them (inside the controller)", [
        f"{WS} node --test --test-reporter=spec tests/app.test.js",
        f"{WS} npm run lint",
        f"{WS} sh -c \"hadolint Dockerfile && echo hadolint: 0 findings\"",
        f"{WS} npm run k8s:validate",
    ], trim=lambda ls: [l for l in ls if not l.startswith("npm notice")])
    capture("04", "environments", "Two environments in one cluster: staging (2 replicas) and production (3 replicas)", [
        "kubectl -n shippulse-staging get deploy,pods,svc -o wide",
        "kubectl -n shippulse-production get deploy,pods,svc -o wide",
        "curl.exe -s http://localhost:8081/version",
        "curl.exe -s http://localhost:8082/version",
    ])
    capture("05", "validate-jenkins", "npm run validate:jenkins (real builds: happy path, decline, broken commit, bad release)",
            ["node scripts/validate-jenkins.js"])
    capture("06", "registry-history", "Immutable tags in the registry; rollout history names the Jenkins build of every revision", [
        "curl.exe -s http://localhost:5001/v2/shippulse/tags/list",
        "kubectl -n shippulse-staging rollout history deploy/shippulse",
        "kubectl -n shippulse-production rollout history deploy/shippulse",
    ])
    capture("07", "naive-vs-pipeline", "Measured: naive CD vs the ShipPulse pipeline (latest tag, rebuild per env, unverified deploy)",
            ["node scripts/compare-naive.js"])
    capture("08", "github-actions-runs", "GitHub Actions: runs of the ShipPulse CI/CD workflow", [
        f"gh run list -R {REPO} -L 8",
        f"gh run view -R {REPO} " + run(f"gh run list -R {REPO} -b main -L 1 --json databaseId --jq .[0].databaseId")[0],
    ])
    capture("09", "validate-github", "npm run validate:github (GitHub API + GHCR + live Render services)",
            ["node scripts/validate-github.js"])
    capture("10", "render-live", "Render: staging and production serve the GHCR image GitHub Actions built", [
        "curl.exe -s https://shippulse-staging.onrender.com/version",
        "curl.exe -s https://shippulse-production.onrender.com/api/info",
    ])
    dashboard("11", "dashboard-kind-production", "http://localhost:8082/")
    dashboard("12", "dashboard-render-production", "https://shippulse-production.onrender.com/")
    print("Done.")


if __name__ == "__main__":
    main()
