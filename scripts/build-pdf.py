"""
Builds docs/2547105_Lab7.pdf from docs/LAB_7_REPORT.md (same look as the Lab 5 and Lab 6 PDFs).
Screenshot-instruction blocks are notes for taking captures, so they are left out of the PDF.
Needs pandoc and Microsoft Edge. Usage: python scripts/build-pdf.py
"""
import os
import re
import subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DOCS = os.path.join(ROOT, "docs")
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"

CSS = """
@page { size: A4; margin: 20mm 18mm 20mm 18mm; }
* { box-sizing: border-box; }
body { font-family: "Times New Roman", Times, Georgia, serif; font-size: 12pt; line-height: 1.38; color: #111; margin: 0; }
p { margin: 0 0 10pt 0; text-align: justify; }
.title-block { text-align: center; margin-bottom: 18pt; }
.title-block h1 { font-size: 20pt; margin: 0 0 6pt 0; }
.title-block .subtitle { font-size: 13.5pt; font-weight: bold; margin: 0 0 12pt 0; }
.title-block .meta-line { margin: 2pt 0; }
h1 { display: none; }
h2 { font-size: 13.5pt; margin: 18pt 0 8pt 0; break-after: avoid; }
h3 { font-size: 12pt; margin: 12pt 0 6pt 0; break-after: avoid; }
h4 { font-size: 12pt; font-style: italic; margin: 10pt 0 4pt 0; }
ul, ol { margin: 6pt 0 12pt 0; padding-left: 22pt; }
li { text-align: justify; margin-bottom: 4pt; }
figure { margin: 12pt 0; text-align: center; break-inside: avoid; }
figure img { max-width: 100%; max-height: 300px; border: 1px solid #bbb; }
figure.dash img { max-height: 520px; }
figure.ui img { max-height: 340px; }
figcaption { font-style: italic; font-size: 10.5pt; margin-top: 6pt; }
pre { background: #f6f6f4; border: 1px solid #ddd; font-family: Consolas, "Courier New", monospace; font-size: 8.6pt;
  line-height: 1.33; padding: 8pt 10pt; white-space: pre-wrap; word-wrap: break-word; break-inside: avoid; }
code { font-family: Consolas, "Courier New", monospace; font-size: 10pt; }
pre code { font-size: inherit; }
table { width: 100%; border-collapse: collapse; margin: 10pt 0 14pt 0; font-size: 10pt; break-inside: avoid; }
th, td { border: 1px solid #999; padding: 4pt 6pt; text-align: left; vertical-align: top; }
th { background: #eee; text-align: center; }
hr { border: none; border-top: 1px solid #999; margin: 14pt 0; }
blockquote { margin: 8pt 0; padding: 6pt 10pt; border-left: 3px solid #999; background: #f7f7f7; font-size: 11pt; }
a { color: #111; }
"""

TITLE = """<div class="title-block">
<h2 style="font-size:20pt;margin:0 0 6pt 0;">Lab Report</h2>
<div class="subtitle">CI/CD Pipelines with Jenkins and GitHub Actions<br>ShipPulse — Automated Build, Test, Smoke Test, Push, Staged Deployment, Approval &amp; Rollback</div>
<div class="meta-line">Achindra Sharma — 2547105 (Individual Submission)</div>
<div class="meta-line">4MCA A — MCA Trimester 5: DevOps Lab (Lab 7)</div>
<div class="meta-line" style="margin-top:8pt;">Repository: https://github.com/Achindra2003/devops-lab7-cicd-shippulse</div>
<div class="meta-line">Jenkins: http://localhost:8080 · kind staging / production: http://localhost:8081 / :8082</div>
<div class="meta-line">Render staging / production: https://shippulse-staging.onrender.com / https://shippulse-production.onrender.com</div>
</div><hr>"""


def main():
    md = open(os.path.join(DOCS, "LAB_7_REPORT.md"), encoding="utf-8").read()
    md = md[md.index("> **Evidence policy"):]                       # title block replaces the header lines
    md = re.sub(r"(?m)^> ### 📸.*\n(?:>.*\n)*", "", md)            # drop screenshot-instruction blocks
    md = re.sub(r"(?m)^---\n\n(?=---)", "", md)

    def fig(m):
        cls = ' class="dash"' if "dashboard" in m.group(2) else ' class="ui"' if "browser/" in m.group(2) else ""
        cap = re.sub(r"`([^`]+)`", r"<code>\1</code>", m.group(3))  # raw HTML: pandoc won't convert markdown here
        return f'<figure{cls}><img src="{m.group(2)}" alt="{m.group(1)}"><figcaption>{cap}</figcaption></figure>'
    md = re.sub(r"!\[([^\]]*)\]\(([^)]+)\)  \n\*(Figure[^\n]*)\*", fig, md)

    body = subprocess.run(["pandoc", "-f", "gfm", "-t", "html"], input=md, capture_output=True, text=True, encoding="utf-8", check=True).stdout
    html = f'<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Lab 7 Report — ShipPulse</title><style>{CSS}</style></head><body>{TITLE}{body}</body></html>'
    out_html = os.path.join(DOCS, "LAB_7_REPORT.html")
    open(out_html, "w", encoding="utf-8").write(html)
    pdf = os.path.join(DOCS, "2547105_Lab7.pdf")
    subprocess.run([EDGE, "--headless=new", "--disable-gpu", "--no-pdf-header-footer", f"--print-to-pdf={pdf}",
                    "file:///" + out_html.replace("\\", "/")], check=True, timeout=120)
    print("wrote", pdf)


if __name__ == "__main__":
    main()
