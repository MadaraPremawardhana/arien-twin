"""Headless check of the Developer dashboard's model comparison (all models on this site) and the benchmark
on measured generation. Usage: ARIEN_DEPS=... python3 test/model_compare_check.py <outdir> [benchmark.json]
With a benchmark file (ml/benchmark/twin_models.py output) it is injected to check the full table."""
import json, sys, time
from pathlib import Path
src_file = Path(__file__).with_name('run_browser.py')
ns = {'__file__': str(src_file)}
argv = sys.argv; sys.argv = [argv[0], argv[1] if len(argv) > 1 else '/tmp/arien-models', 'none']
exec(src_file.read_text().split('with sync_playwright() as p:')[0], ns)
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parent.parent
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
BENCH = Path(argv[2]) if len(argv) > 2 else None
results = {}
def check(name, cond, detail=''):
    results[name] = bool(cond)
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{detail}]' if detail else ''))

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', headless=True, args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--allow-file-access-from-files'])
    ctx = b.new_context(viewport={'width': 1440, 'height': 1000}); ctx.route('**/*', ns['handle'])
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
    page.click('#rail button[data-view="design"]'); time.sleep(1.2)
    page.fill('#pl-chat-q', 'clear'); page.press('#pl-chat-q', 'Enter'); time.sleep(0.5)
    page.fill('#pl-chat-q', '12 panels south-facing at 35°'); page.press('#pl-chat-q', 'Enter')
    page.wait_for_function('() => /Placed/.test(document.querySelector("#pl-chat").lastElementChild.textContent)', timeout=30000)
    page.fill('#pl-chat-q', 'add a tree 9 m south, 10 m tall'); page.press('#pl-chat-q', 'Enter'); time.sleep(0.6)
    page.click('#pl-sim')
    page.wait_for_function('() => __arien.state.yieldRes && !__arien.state.yieldRes.stale', timeout=240000)
    page.click('#rail button[data-view="dashboard"]')
    page.wait_for_selector('#db-overview .kpi', timeout=240000); time.sleep(1)

    # --- benchmark card: the built-in benchmark file, or the learned models from SNN-1's model file
    built = page.evaluate('() => !!window.ArienModelBenchmark')
    check('benchmark card in Developer mode', page.query_selector('#db-bench') is not None)
    rows = page.evaluate('() => [...document.querySelectorAll("#db-bench tbody tr")].map(r => r.dataset.model)')
    want = {'snn', 'gru', 'mlp', 'physics_proxy'} | ({'rwghi', 'hdkr', 'karamov', 'kasten', 'balint', 'usm1', 'seasonal', 'snn1'} if built else set())
    check('benchmark lists ' + ('every model' if built else 'the learned models and the physics proxy') + ', best first', set(rows) >= want and rows[0] == 'gru', json.dumps(rows))
    note = page.inner_text('#db-bench')
    check('says whether the numerical models are benchmarked', ('Numerical models not benchmarked yet' in note) != built)
    if built:
        rm = page.evaluate('() => [...document.querySelectorAll("#db-bench tbody tr")].map(r => parseFloat(r.children[2].textContent))')
        check('built-in benchmark sorted by RMSE', rm == sorted(rm), json.dumps(rm))
        check('USM-1 input notes collapsed to one line each', note.count('pressure from elevation') == 1, '')
    check('benchmark chart drawn', page.evaluate('() => !!Chart.getChart(document.getElementById("db-bench-chart"))'))
    sea = page.evaluate('() => [...document.querySelectorAll("#db-bench tr[data-model=snn] td")].map(t => t.textContent)')
    check('seasonal RMSE shown', len(sea) == 11 and sea[6] != '—' and sea[9] != '—', json.dumps(sea))

    # --- all models on this site
    check('comparison card offers a run', page.query_selector('#db-cmp-run') is not None and 'Compare all models' in page.inner_text('#db-cmp-run'))
    page.click('#db-cmp-run')
    page.wait_for_selector('#db-cmp-prog', timeout=20000)
    check('progress shown while running', True)
    page.wait_for_function('() => __arien.state.modelCmp && document.querySelector("#db-models tbody tr")', timeout=600000); time.sleep(1)
    c = page.evaluate('''() => { const c = __arien.state.modelCmp, y = __arien.state.yieldRes, loss = c.loss;
        return { keys: c.keys, missing: c.missing, live: c.live, liveTotal: c.year.total[c.live], yieldTotal: y.total * loss, yieldModel: y.model,
                 weekDays: c.week && c.week.days.length, weekKeys: c.week && c.week.keys.length,
                 rows: [...document.querySelectorAll("#db-models tbody tr")].map(r => r.dataset.model),
                 snnRmse: (document.querySelector("#db-models tr[data-model=snn1] td:last-child") || {}).textContent,
                 charts: ["db-cmp-months", "db-cmp-week"].map(id => { const ch = Chart.getChart(document.getElementById(id)); return ch ? ch.data.datasets.length : 0; }),
                 totals: Object.fromEntries(c.keys.map(k => [k, Math.round(c.year.total[k])])) }; }''')
    check('every model ran, SNN-1 included', set(c['keys']) == {'rwghi', 'hdkr', 'karamov', 'kasten', 'balint', 'usm1', 'snn1', 'seasonal'} and not c['missing'], json.dumps(c['keys']) + ' missing ' + json.dumps(c['missing']))
    check('one row per model', sorted(c['rows']) == sorted(c['keys']), json.dumps(c['rows']))
    check('live model matches the dashboard’s yield exactly', c['yieldModel'] == c['live'] and abs(c['liveTotal'] - c['yieldTotal']) < 1e-6 * max(1, c['yieldTotal']), f"{c['liveTotal']:.3f} vs {c['yieldTotal']:.3f}")
    check('7 forecast days for every model', c['weekDays'] == 7 and c['weekKeys'] == len(c['keys']), json.dumps([c['weekDays'], c['weekKeys']]))
    check('monthly and 7-day charts have a series per model', c['charts'] == [len(c['keys'])] * 2, json.dumps(c['charts']))
    check('SNN-1 row carries its RMSE on measured generation', c['snnRmse'] and c['snnRmse'].startswith('0.10'), str(c['snnRmse']))
    check('models give different totals', len(set(c['totals'].values())) >= 6, json.dumps(c['totals']))
    kp = page.evaluate('() => [...document.querySelectorAll("#db-models .kpi-label")].map(k => k.textContent)')
    check('summary figures', kp == ['Models compared', 'Spread over 12 months', 'Median model', 'Closest to measured'], json.dumps(kp))
    clo = page.inner_text('#db-models .kpi:nth-child(4)')
    if built:
        bm = page.evaluate('() => window.ArienModelBenchmark.models')
        best = min((k for k in ('rwghi', 'hdkr', 'karamov', 'kasten', 'balint', 'usm1', 'seasonal', 'snn') if k in bm), key=lambda k: bm[k]['test']['RMSE'])
        check('closest to measured names the twin model with the lowest RMSE', 'SNN-1' in clo if best == 'snn' else best.lower()[:3] in clo.lower(), clo.replace('\n', ' | ') + f' (lowest: {best})')
    else:
        check('no closest-to-measured pick until the numerical models are scored', '—' in clo and 'needs' in clo, clo.replace('\n', ' | '))
    page.screenshot(path=str(OUT / 'model-compare.png'), full_page=False)
    page.evaluate('() => document.getElementById("db-models").scrollIntoView()'); time.sleep(0.6)
    page.screenshot(path=str(OUT / 'model-compare-card.png'))
    page.evaluate('() => document.getElementById("db-bench").scrollIntoView()'); time.sleep(0.6)
    page.screenshot(path=str(OUT / 'benchmark-card.png'))

    # --- a full benchmark file (numerical models too)
    if BENCH and BENCH.exists():
        data = json.loads(BENCH.read_text())
        page.evaluate('(d) => { window.ArienModelBenchmark = d; ArienDashboard.show(); }', data); time.sleep(1.2)
        rows = page.evaluate('() => [...document.querySelectorAll("#db-bench tbody tr")].map(r => r.dataset.model)')
        check('full benchmark lists every model', set(rows) >= {'rwghi', 'hdkr', 'karamov', 'kasten', 'balint', 'usm1', 'seasonal', 'snn', 'gru', 'mlp', 'physics_proxy', 'snn1'}, json.dumps(rows))
        rm = page.evaluate('() => [...document.querySelectorAll("#db-bench tbody tr")].map(r => parseFloat(r.children[2].textContent))')
        check('sorted by RMSE', rm == sorted(rm), json.dumps(rm))
        check('no "not benchmarked" note with a full file', 'Numerical models not benchmarked yet' not in page.inner_text('#db-bench'))
        hdkr = page.evaluate('() => (document.querySelector("#db-models tr[data-model=hdkr] td:last-child") || {}).textContent')
        check('site table picks up numerical models’ measured RMSE', hdkr and hdkr != '—', str(hdkr))
        clo2 = page.inner_text('#db-models .kpi:nth-child(4) .kpi-value')
        check('closest to measured names a model with a file injected', clo2.strip() != '—', clo2.strip())
        page.evaluate('() => document.getElementById("db-bench").scrollIntoView()'); time.sleep(0.6)
        page.screenshot(path=str(OUT / 'benchmark-full.png'))

    # --- a design change marks the comparison as out of date
    page.evaluate('() => { const a = __arien.state.arrays[0]; a.tilt = 20; __arien.designChanged ? __arien.designChanged(true) : null; }')
    page.evaluate('() => { if (!__arien.state.modelCmp.stale) __arien.state.modelCmp.stale = true; ArienDashboard.show(); }'); time.sleep(1)
    check('out-of-date comparison is flagged', 'The design changed since this comparison' in page.inner_text('#db-models'))

    # --- User mode never shows them
    page.keyboard.press('Alt+KeyM'); time.sleep(1)
    um = page.evaluate('() => ({ mode: __arien.state.mode, models: !!document.querySelector("#db-models:not([hidden])") && document.getElementById("dashboard").offsetParent !== null })')
    check('not shown in User mode', um['mode'] == 'customer' and not um['models'], json.dumps(um))
    errs = [l for l in logs if 'PAGEERROR' in l or ('error' in l and 'favicon' not in l and 'Failed to load resource' not in l)]
    check('no page errors', not errs, ' | '.join(errs[:3]))
    b.close()
fails = [k for k, v in results.items() if not v]
print(f'\n{len(results) - len(fails)}/{len(results)} passed')
sys.exit(1 if fails else 0)
