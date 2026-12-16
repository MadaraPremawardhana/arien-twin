"""Headless check of SNN-1 (the ARIEN Machine Learning spiking network) in Developer mode: model list and card,
inputs loaded on demand, power from the network, the shading switch, the yield estimate, User mode, sites outside GB.
Usage: ARIEN_DEPS=... python3 test/snn_check.py <outdir>"""
import json, sys, time
from pathlib import Path
src_file = Path(__file__).with_name('run_browser.py')
ns = {'__file__': str(src_file)}
argv = sys.argv; sys.argv = [argv[0], argv[1] if len(argv) > 1 else '/tmp/arien-snn', 'none']
exec(src_file.read_text().split('with sync_playwright() as p:')[0], ns)
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parent.parent
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
results = {}
def check(name, cond, detail=''):
    results[name] = bool(cond)
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{detail}]' if detail else ''))

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', headless=True, args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--allow-file-access-from-files'])
    ctx = b.new_context(viewport={'width': 1440, 'height': 900})
    snn_reqs = []
    def handle(route):
        u = route.request.url
        if 'open-meteo.com' in u and 'direct_normal_irradiance' in u: snn_reqs.append(u)
        return ns['handle'](route)
    ctx.route('**/*', handle)
    page = ctx.new_page(); logs = []
    page.on('pageerror', lambda e: logs.append('PAGEERROR ' + str(e)[:400]))
    page.on('console', lambda m: logs.append(m.type + ' ' + m.text[:300]) if m.type == 'error' else None)
    page.goto((ROOT / 'index.html').as_uri() + '?mode=dev')
    page.wait_for_function('() => window.__arien', timeout=60000)
    page.select_option('#s-src', 'none'); page.click('#s-world')
    page.wait_for_function('() => document.getElementById("step-wx").dataset.state === "active"', timeout=120000)
    page.click('#s-wx')
    page.wait_for_function('() => document.getElementById("boot").classList.contains("gone") && window.__arien.state.run', timeout=180000)
    time.sleep(1)
    check('SNN-1 is not fetched until it is used', len(snn_reqs) == 0, str(len(snn_reqs)))
    page.click('#rail button[data-panel="models"]'); time.sleep(0.5)
    lab = page.evaluate('() => { const i = document.querySelector("#model-live input[value=snn1]"); return i ? i.closest("label").innerText : ""; }')
    check('Models panel lists SNN-1 as experimental and learned', 'SNN' in lab and 'learned' in lab and 'EXPERIMENTAL' in lab.upper(), lab)
    card = page.inner_text('#model-snn-card')
    _m = json.loads((ROOT / 'src' / 'snn-model.json').read_text())
    _n = (_m.get('trained') or {}).get('n_systems')
    if _m.get('synthetic'):
        check('model card shows training details and labels stand-in weights', 'Stand-in weights' in card and f'trained on {_n} systems' in card and 'RMSE' in card, card[:200])
    else:
        check('model card shows the real training run, with no stand-in label', 'Stand-in weights' not in card and f'trained on {_n} systems' in card and 'RMSE' in card, card[:200])
    page.check('#model-live input[value="snn1"]')
    page.wait_for_function('() => __arien.state.run && __arien.state.run.keys.includes("snn1")', timeout=180000)
    time.sleep(0.5)
    st = page.inner_text('#model-snn-status')
    check('selecting SNN-1 loads its inputs once (DNI, cloud layers, humidity, rain)', 'inputs loaded' in st and len(snn_reqs) == 1, f'{st} | {len(snn_reqs)} requests')
    r = page.evaluate('''() => { const run = __arien.state.run, s = __arien.state.wx.series, a = __arien.state.arrays;
        return { energy: run.energy.snn1, peak: run.peak.snn1, hdkr: run.energy.hdkr || null, n: run.times.length, kwp: a.reduce((t, x) => t + window.ArienPanels.arrayKwp(x), 0) }; }''')
    check('SNN-1 gives power over the period', r['energy'] > 0.5 and r['peak'] > 0.05 and r['peak'] <= r['kwp'] * 1.1 / 0.86 + 1e-6, json.dumps(r))
    # the twin's figure at a mid-hour step equals the network's output for that hour x kWp / (1 - losses), shading off
    m = page.evaluate('''() => { const st = __arien.state, run = st.run, s = st.wx.series, loss = 1 - (window.ArienFinance.DEFAULTS.systemLosses) / 100;
        let worst = 0, n = 0;
        for (let i = 0; i < s.time.length; i++) {
          const t = s.time[i] - 1800000, j = run.times.indexOf(t); if (j < 0) continue;
          let want = 0;
          st.arrays.forEach(a => { const g = window.ArienPhysics.buildArrayGeometry(a), o = __arien.orientOf(g), v = __arien.snnSeries(o.tilt, o.orient); want += v.y[i] * window.ArienPanels.arrayKwp(a) / loss; });
          worst = Math.max(worst, Math.abs(run.kw.snn1[j] - want)); n++;
        }
        return { worst, n }; }''')
    check('the twin’s SNN-1 power is the network’s output (× kWp ÷ (1 − losses))', m['n'] > 100 and m['worst'] < 1e-6, json.dumps(m))
    no_shade = r['energy']
    has_shade = page.evaluate('() => __arien.state.run.kwFree && __arien.state.run.kwFree.reduce((t, v) => t + v, 0) * 0.25')
    check('with the twin’s shading off, SNN-1 has no shading loss', abs(has_shade - no_shade) < 1e-6, f'{has_shade} vs {no_shade}')
    page.check('#model-snn-shade')
    page.wait_for_function(f'() => __arien.state.run && __arien.state.run.keys.includes("snn1") && Math.abs(__arien.state.run.energy.snn1 - {no_shade}) > 1e-9', timeout=180000)
    shaded = page.evaluate('() => __arien.state.run.energy.snn1')
    check('switching the twin’s shading on lowers SNN-1’s energy (demo tree)', shaded < no_shade, f'{shaded:.3f} < {no_shade:.3f} kWh')
    page.uncheck('#model-snn-shade'); time.sleep(0.3)
    page.screenshot(path=str(OUT / 'snn-models-panel.png'))
    # yield estimate with SNN-1 live
    y = page.evaluate('async () => { const r = await __arien.estimateYield(); return r ? { model: r.model, total: r.total, specific: r.specific, months: r.months.map(v => Math.round(v)) } : null; }')
    check('yield estimate runs with SNN-1', y and y['model'] == 'snn1' and y['total'] > 0 and 200 < y['specific'] < 2000, json.dumps(y))
    check('yield is higher in summer than winter', y and y['months'][5] > y['months'][11], json.dumps(y and y['months']))
    # User mode: SNN-1 stays in Developer mode
    page.keyboard.press('Alt+KeyM'); time.sleep(0.8)
    u = page.evaluate('() => ({ mode: __arien.state.mode, live: __arien.state.live })')
    check('User mode switches back to the physics model', u['mode'] == 'customer' and u['live'] != 'snn1', json.dumps(u))
    page.keyboard.press('Alt+KeyM'); time.sleep(0.8)
    d = page.evaluate('() => ({ mode: __arien.state.mode, live: __arien.state.live, checked: document.querySelector("#model-live input[value=snn1]").checked })')
    check('Developer mode gets SNN-1 back as the live model', d['mode'] == 'dev' and d['live'] == 'snn1' and d['checked'], json.dumps(d))
    # a site outside the area it covers
    o = page.evaluate('async () => { const s = __arien.state.site, keep = [s.lat, s.lon]; s.lat = 48.85; s.lon = 2.35; const ok = await __arien.ensureSnn(__arien.state.wx.series, true); const msg = document.getElementById("model-snn-status").textContent; s.lat = keep[0]; s.lon = keep[1]; return { ok, msg }; }')
    check('a site outside Great Britain and Northern Ireland is refused with a reason', o['ok'] is False and 'outside the area' in o['msg'], o['msg'])
    errs = [l for l in logs if 'PAGEERROR' in l or ('error' in l and 'favicon' not in l and 'Failed to load resource' not in l)]
    check('no page errors', not errs, ' | '.join(errs[:3]))
    b.close()
fails = [k for k, v in results.items() if not v]
print(f'\n{len(results) - len(fails)}/{len(results)} passed')
sys.exit(1 if fails else 0)
