"""Assemble src/ into one self-contained HTML file: index.html at the repository root (served by GitHub Pages)."""
import base64
from pathlib import Path

root = Path(__file__).parent
src = root / "src"
html = (src / "template.html").read_text()
parts = {
    "/*@@STYLE@@*/": (src / "style.css").read_text(),
    "/*@@PHYSICS@@*/": (src / "physics.js").read_text(),
    "/*@@WEATHER@@*/": (src / "weather.js").read_text(),
    "/*@@MODELS@@*/": (src / "models.js").read_text(),
    "/*@@PANELS@@*/": (src / "panels.js").read_text(),
    "/*@@PLACES@@*/": (src / "places.js").read_text(),
    "/*@@PLANNER@@*/": (src / "planner.js").read_text(),
    "/*@@CHARTS@@*/": (src / "charts.js").read_text(),
    "/*@@FINANCE@@*/": (src / "finance.js").read_text(),
    "/*@@DASHBOARD@@*/": (src / "dashboard.js").read_text(),
    "/*@@PRODUCTS@@*/": (src / "products.js").read_text(),
    "/*@@SNN@@*/": (src / "snn.js").read_text(),
    "/*@@SNNMODEL@@*/": "window.ArienSnnModel = " + (src / "snn-model.json").read_text().strip() + ";",
    # every model scored on measured uk_pv generation (ml/benchmark/twin_models.py, run by the Model benchmark workflow)
    "/*@@MODELBENCH@@*/": "window.ArienModelBenchmark = " + ((src / "model-benchmark.json").read_text().strip() if (src / "model-benchmark.json").exists() else "null") + ";",
    "/*@@ASK@@*/": (src / "ask.js").read_text(),
    "/*@@CUSTOMER@@*/": (src / "customer.js").read_text(),
    "/*@@REPORT@@*/": (src / "report.js").read_text(),
    "/*@@ACCOUNT@@*/": (src / "account.js").read_text(),
    "/*@@APP@@*/": (src / "app.js").read_text(),
}
for marker, body in parts.items():
    assert html.count(marker) == 1, marker
    assert "</script" not in body.lower() or marker == "/*@@STYLE@@*/", f"{marker} contains a closing script tag"
    html = html.replace(marker, body)
# brand images inline, so the page stays one file
data_uri = lambda p: "data:image/png;base64," + base64.b64encode((root / p).read_bytes()).decode()
html = html.replace("@@LOGO@@", data_uri("assets/arien-logo-white.png")).replace("@@FAVICON@@", data_uri("assets/favicon.png"))
assert "@@" not in html.replace("/*@@", "").replace("@@*/", ""), "unreplaced marker"
out = root / "index.html"
out.write_text(html)
print(f"wrote {out} ({out.stat().st_size / 1024:.0f} KB)")
