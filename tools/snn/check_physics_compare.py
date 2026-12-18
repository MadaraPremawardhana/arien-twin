"""Fidelity check for tools/snn/physics_compare.js: the twin's own yield estimate (browser, obstacles removed,
unshaded total, one model at a time) against the Node harness on the same synthetic weather and arrays.
Usage: ARIEN_DEPS=... python3 tools/snn/check_physics_compare.py <outdir>"""
import json, subprocess, sys, time, urllib.parse as up
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
src_file = ROOT / 'test' / 'run_browser.py'
ns = {'__file__': str(src_file)}
argv = sys.argv; sys.argv = [argv[0], argv[1] if len(argv) > 1 else '/tmp/arien-pc', 'none']
exec(src_file.read_text().split('with sync_playwright() as p:')[0], ns)
from playwright.sync_api import sync_playwright
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
KEYS = ['kasten', 'balint', 'karamov', 'hdkr', 'rwghi', 'usm1', 'seasonal']
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', headless=True, args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--allow-file-access-from-files'])
    ctx = b.new_context(viewport={'width': 1440, 'height': 900}); ctx.route('**/*', ns['handle'])
    page = ctx.new_page()
    page.goto((ROOT / 'index.html').as_uri() + '?mode=dev')
    page.wait_for_function('() => window.__arien', timeout=60000)
    page.select_option('#s-src', 'none'); page.click('#s-world')
    page.wait_for_function('() => document.getElementById("step-wx").dataset.state === "active"', timeout=120000)
    page.click('#s-wx')
    page.wait_for_function('() => document.getElementById("boot").classList.contains("gone") && window.__arien.state.run', timeout=180000)
    time.sleep(1)
    twin = page.evaluate('''async (keys) => {
      const A = window.__arien, st = A.state; st.objects = []; A.designChanged && A.designChanged();
      const out = {};
      for (const k of keys) {
        st.live = k; st.compare = {};
        const r = await A.estimateYield();
        out[k] = { unshaded: r.unshadedTotal, model: r.model };
      }
      const s = st.yearWx;
      return { out, arrays: JSON.parse(JSON.stringify(st.arrays)), lat: st.site.lat, lon: st.site.lon,
               start: new Date(s.start).toISOString(), end: new Date(s.end).toISOString(), n: s.time.length, days: (s.end - s.start) / 86400000 + 1 / 24 };
    }''', KEYS)
    b.close()
# The same synthetic weather the page received, for the series' dates
d0, d1 = twin['start'][:10], twin['end'][:10]
VARS = 'temperature_2m,cloud_cover,wind_speed_10m,wind_direction_10m,weather_code,shortwave_radiation,diffuse_radiation,cloud_cover_low,cloud_cover_mid,cloud_cover_high,precipitation,surface_pressure,relative_humidity_2m,snow_depth'
qs = {'latitude': [f"{twin['lat']:.5f}"], 'longitude': [f"{twin['lon']:.5f}"], 'start_date': [d0], 'end_date': [d1], 'hourly': [VARS]}
wx = ns['weather'](qs); aod = ns['weather']({**qs, 'hourly': ['aerosol_optical_depth']})
inp = OUT / 'pc_in.jsonl'; outp = OUT / 'pc_out.jsonl'
inp.write_text(json.dumps({'ss_id': 0, 'lat': twin['lat'], 'lon': twin['lon'], 'tilt': 0, 'orient': 180, 'wx': wx, 'aod': aod, 'arrays': twin['arrays']}) + '\n')
subprocess.run(['node', str(ROOT / 'tools' / 'snn' / 'physics_compare.js'), str(inp), str(outp)], check=True)
r = json.loads(outp.read_text().splitlines()[0])
scale = 365 / twin['days'] if twin['days'] > 300 else 1
# restrict to the series' hours
times = r['time']; lo = min(i for i, t in enumerate(times) if t >= __import__('datetime').datetime.fromisoformat(twin['start'].replace('Z', '+00:00')).timestamp() * 1000)
n = twin['n']
ok = True
print(f"series {twin['start']} .. {twin['end']} ({n} hours), {len(twin['arrays'])} arrays, {r['kwp']:.2f} kWp")
for k in KEYS:
    h = sum((v or 0) for v in r['models'][k][lo:lo + n]) * r['kwp'] * scale
    tw = twin['out'][k]['unshaded']
    rel = abs(h - tw) / max(tw, 1e-9)
    good = rel < 1e-6
    ok &= good
    print(f"{'PASS' if good else 'FAIL'} {k:9s} twin {tw:10.3f} kWh  harness {h:10.3f} kWh  rel diff {rel:.2e}")
sys.exit(0 if ok else 1)
