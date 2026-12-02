"""Headless check of Customer mode: Alt+M switching, the overview, any dates (forecast, recorded, typical weather),
the sun simulation and questions. Usage: ARIEN_DEPS=... python3 test/customer_check.py <outdir>"""
import json, sys, time
from pathlib import Path
src_file = Path(__file__).with_name('run_browser.py')
ns = {'__file__': str(src_file)}
argv = sys.argv; sys.argv = [argv[0], argv[1] if len(argv) > 1 else '/tmp/arien-customer', 'none']
exec(src_file.read_text().split('with sync_playwright() as p:')[0], ns)
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parent.parent
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
results = {}
def check(name, cond, detail=''):
    results[name] = bool(cond)
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{detail}]' if detail else ''))

def boot(page, url):
    page.goto(url)
    page.wait_for_function('() => window.__arien', timeout=60000)
    page.select_option('#s-src', 'none'); page.click('#s-world')
    page.wait_for_function('() => document.getElementById("step-wx").dataset.state === "active"', timeout=120000)
    page.click('#s-wx')
    page.wait_for_function('() => document.getElementById("boot").classList.contains("gone") && window.__arien.state.run', timeout=120000)
    time.sleep(1)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', headless=True, args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--allow-file-access-from-files'])
    ctx = b.new_context(viewport={'width': 1440, 'height': 900}); ctx.route('**/*', ns['handle'])
    page = ctx.new_page(); logs = []
    page.on('pageerror', lambda e: logs.append('PAGEERROR ' + str(e)[:400]))
    page.on('console', lambda m: logs.append(m.type + ' ' + m.text[:300]) if m.type == 'error' else None)
    url = (ROOT / 'index.html').as_uri()
    boot(page, url)
    st = page.evaluate('() => ({ mode: __arien.state.mode, view: __arien.state.view, rail: getComputedStyle(document.getElementById("rail")).display, cust: document.getElementById("customer").hidden })')
    check('a copy opened from a file starts in developer mode', st['mode'] == 'dev' and st['view'] == 'twin' and st['rail'] != 'none' and st['cust'], json.dumps(st))
    check('developer rail has a Customer button', page.is_visible('#rail button[data-mode="customer"]'))
    # --- Alt+M into customer mode
    page.keyboard.press('Alt+KeyM')
    page.wait_for_function('() => __arien.state.view === "customer"', timeout=10000)
    st = page.evaluate('() => ({ mode: __arien.state.mode, rail: getComputedStyle(document.getElementById("rail")).display, cust: !document.getElementById("customer").hidden, stored: localStorage.getItem("arien-twin-mode"), back: getComputedStyle(document.getElementById("cu-back")).display })')
    check('Alt+M switches to the customer view and hides the developer rail', st['mode'] == 'customer' and st['rail'] == 'none' and st['cust'] and st['back'] == 'none', json.dumps(st))
    check('the choice is remembered in this browser', st['stored'] == 'customer')
    page.wait_for_selector('#cu-hero .cu-tile', timeout=180000)
    page.wait_for_selector('#cu-range .cu-result', timeout=120000); time.sleep(1.2)
    hero = page.inner_text('#cu-hero')
    check('overview says what the plan makes and saves in a sentence', 'kWh' in hero and '£' in hero and 'a year' in hero, hero[:160])
    tiles = page.evaluate('() => [...document.querySelectorAll("#cu-hero .cu-tile-label")].map(e => e.textContent)')
    check('four plain figures', tiles == ['Makes in a year', 'Saves in a year', 'Pays for itself in', 'CO₂ avoided'], json.dumps(tiles))
    check('no model names on the overview', not any(w in page.inner_text('#cu-body').split('How this is worked out')[0] for w in ['HDKR', 'Kasten', 'Bálint', 'USM', 'Karamov', 'irradiance']))
    check('plan from above draws every panel', page.evaluate('() => document.querySelectorAll("#cu-plan-static .pv").length === __arien.state.arrays.reduce((t, a) => t + a.rows * a.cols, 0)'))
    check('plan lists what is around the panels', 'Around them' in page.inner_text('#cu-facts') or 'Nothing around' in page.inner_text('#cu-facts'), page.inner_text('#cu-facts')[:200])
    r = page.evaluate('() => { const s = ArienCustomer._state(); return { n: s.range.days.length, kinds: [...new Set(s.range.days.map(d => d.kind))], sel: s.sel, kwh: s.range.kwh }; }')
    check('opens on the next 7 days from the forecast', r['n'] == 7 and r['kinds'] == ['forecast'] and r['kwh'] > 0, json.dumps(r))
    check('seven day tiles with a weather word', page.evaluate('() => document.querySelectorAll("#cu-range .cu-day").length') == 7)
    fc = page.evaluate('''() => { const s = ArienCustomer._state(), f = __arien.state.forecastRes, loss = 1 - (window.ArienFinance.DEFAULTS.systemLosses) / 100;
        return { range: s.range.kwh, fc: f.total * loss }; }''')
    check('the 7 days match the forecast total (within 2%)', abs(fc['range'] - fc['fc']) / fc['fc'] < 0.02, json.dumps(fc))
    page.screenshot(path=str(OUT / '01-customer-overview.png'), full_page=False)
    # --- sun simulation
    page.wait_for_selector('#cu-sun-svg', timeout=10000)
    sim0 = page.evaluate('() => ({ panels: [...document.querySelectorAll("#cu-sun-svg .pv")].map(e => e.getAttribute("fill")), stats: document.getElementById("cu-stats").innerText })')
    check('sun simulation colours the panels and shows the time and power', all(f for f in sim0['panels']) and 'Power now' in sim0['stats'], sim0['stats'][:120])
    page.evaluate('''() => { const s = document.getElementById('cu-slider'); s.value = String(+s.min + (s.max - s.min) * 0.15); s.dispatchEvent(new Event('input')); }''')
    time.sleep(0.3)
    early = page.evaluate('() => ({ t: ArienCustomer._state().sim.t, shadows: document.querySelector("#cu-sun-svg .shadows").innerHTML.length, time: document.querySelector("#cu-stats .cu-stat b").textContent })')
    page.evaluate('''() => { const s = document.getElementById('cu-slider'); s.value = String(+s.min + (s.max - s.min) * 0.5); s.dispatchEvent(new Event('input')); }''')
    time.sleep(0.3)
    noon = page.evaluate('() => ({ t: ArienCustomer._state().sim.t, time: document.querySelector("#cu-stats .cu-stat b").textContent, objects: __arien.state.objects.length })')
    check('moving the slider moves the time', early['time'] != noon['time'], f"{early['time']} → {noon['time']}")
    check('objects cast shadows on the plan', noon['objects'] == 0 or early['shadows'] > 20, json.dumps(early))
    page.click('#cu-play'); time.sleep(1.5)
    played = page.evaluate('() => ArienCustomer._state().sim')
    check('Play moves the sun forward', played['playing'] and played['t'] > noon['t'], json.dumps(played))
    page.click('#cu-play')
    page.locator('#cu-sun').scroll_into_view_if_needed(); time.sleep(0.4)
    page.screenshot(path=str(OUT / '02-sun-simulation.png'))
    # --- recorded weather: a past period outside the last 12 months is fetched
    page.evaluate('() => ArienCustomer._setRange("2024-07-01", "2024-07-07")')
    r = page.evaluate('() => { const s = ArienCustomer._state(); return { n: s.range.days.length, kinds: [...new Set(s.range.days.map(d => d.kind))], kwh: s.range.kwh, src: s.range.sources }; }')
    check('past dates use recorded weather', r['n'] == 7 and r['kinds'] == ['recorded'] and r['kwh'] > 0, json.dumps(r))
    check('summer week uses past tense', 'would have made' in page.inner_text('#cu-range'))
    # --- last 7 days: some inside the 12-month run, some fetched as archived forecasts
    page.click('#cu-presets [data-preset="last7"]')
    page.wait_for_function('() => { const s = ArienCustomer._state(); return s.range && s.sel && s.range.start === s.sel.start && s.sel.start > "2026"; }', timeout=120000)
    r = page.evaluate('() => ArienCustomer._state().range.days.map(d => [d.date, d.kind, +d.kwh.toFixed(2)])')
    check('last 7 days are recorded weather with power on every day', all(k == 'recorded' and v > 0 for _, k, v in r), json.dumps(r))
    # --- typical weather a year ahead
    page.click('#cu-presets [data-preset="next12"]')
    page.wait_for_function('() => ArienCustomer._state().range && ArienCustomer._state().range.days.length === 365', timeout=120000)
    r = page.evaluate('''() => { const s = ArienCustomer._state().range, k = {}; s.days.forEach(d => { k[d.kind] = (k[d.kind] || 0) + 1; });
        const y = __arien.state.yieldRes, loss = 1 - window.ArienFinance.DEFAULTS.systemLosses / 100; return { kinds: k, kwh: s.kwh, year: y.total * loss, zero: s.days.filter(d => d.kwh <= 0).length, bars: Chart.getChart(document.getElementById('cu-range-chart')).data.labels.length }; }''')
    check('the next 12 months: forecast first, then typical weather', r['kinds'].get('forecast') == 7 and r['kinds'].get('typical') == 358, json.dumps(r))
    check('a typical year is close to the yield estimate (within 6%)', abs(r['kwh'] - r['year']) / r['year'] < 0.06, json.dumps(r))
    check('no empty days in a typical year', r['zero'] == 0, json.dumps(r))
    check('a long period is shown as months', 12 <= r['bars'] <= 13, json.dumps(r))
    check('typical weather is labelled as a guide', 'Typical weather' in page.inner_text('#cu-range') and 'not a forecast' in page.inner_text('#cu-range'))
    page.screenshot(path=str(OUT / '03-next-12-months.png'))
    # --- questions
    def ask(q):
        n = page.evaluate('() => ArienCustomer._state().log.length')
        page.fill('#cu-q', q); page.press('#cu-q', 'Enter')
        page.wait_for_function(f'() => {{ const l = ArienCustomer._state().log; return l.length >= {n + 2} && !l[l.length - 1].pending; }}', timeout=120000)
        return page.evaluate('() => { const l = ArienCustomer._state().log; return l[l.length - 1]; }')
    a = ask('How much will I save?')
    check('savings question answered in pounds', '£' in a['text'] and 'a year' in a['text'], a['text'])
    a = ask('How much did my panels make last July?')
    sel = page.evaluate('() => ArienCustomer._state().sel')
    check('a dated question moves the dates to match', sel['start'].endswith('-07-01') and sel['end'].endswith('-07-31') and 'would have made' in a['text'], a['text'] + ' ' + json.dumps(sel))
    a = ask('Show me the sun on 21 June')
    time.sleep(1.2)
    s = page.evaluate('() => ArienCustomer._state()')
    check('"show me the sun" picks that day and plays it', s['sel']['start'].endswith('-06-21') and s['sim']['playing'], json.dumps(s['sel']) + ' ' + a['text'])
    page.click('#cu-play') if s['sim']['playing'] else None
    a = ask('Does shade matter?')
    check('shade question answered with a percentage', '%' in a['text'], a['text'])
    a = ask('When should I run the dishwasher?')
    check('appliance question gives a time window', '–' in a['text'] or 'midday' in a['text'], a['text'])
    a = ask('banana')
    check('an unclear question offers examples', 'ask things like' in a['text'] and page.evaluate('() => document.querySelectorAll("#cu-suggest .chip").length') >= 4, a['text'])
    page.locator('#cu-ask').scroll_into_view_if_needed(); time.sleep(0.3)
    page.screenshot(path=str(OUT / '04-questions.png'))
    page.click('#cu-how summary'); time.sleep(0.2)
    check('"How this is worked out" names the model for those who want it', 'model:' in page.inner_text('#cu-how'))
    # --- customer links to design and 3D, with a way back
    page.click('#cu-edit'); time.sleep(1)
    st = page.evaluate('() => ({ view: __arien.state.view, back: getComputedStyle(document.getElementById("cu-back")).display })')
    check('Change my design opens the planner with a way back', st['view'] == 'design' and st['back'] != 'none', json.dumps(st))
    page.screenshot(path=str(OUT / '05-planner-back.png'))
    page.click('#cu-back'); page.wait_for_function('() => __arien.state.view === "customer"', timeout=10000)
    page.wait_for_selector('#cu-range .cu-result', timeout=120000)
    check('the way back returns to the customer view', True)
    # --- back to developer mode
    page.keyboard.press('Alt+KeyM'); time.sleep(0.6)
    st = page.evaluate('() => ({ mode: __arien.state.mode, view: __arien.state.view, rail: getComputedStyle(document.getElementById("rail")).display })')
    check('Alt+M returns to the developer view', st['mode'] == 'dev' and st['view'] != 'customer' and st['rail'] != 'none', json.dumps(st))
    page.focus('#site-search') if page.is_visible('#site-search') else None
    page.evaluate('() => document.getElementById("rail").querySelector("button[data-mode]").click()')
    time.sleep(0.5)
    check('the rail button switches to customer mode too', page.evaluate('() => __arien.state.mode') == 'customer')
    # --- remembered on reload
    page2 = ctx.new_page(); page2.on('pageerror', lambda e: logs.append('PAGEERROR ' + str(e)[:400]))
    boot(page2, url)
    try: page2.wait_for_function('() => __arien.state.view === "customer"', timeout=15000); ok = True
    except Exception: ok = False
    check('reload opens in the remembered customer mode', ok, json.dumps(page2.evaluate('() => ({ mode: __arien.state.mode, view: __arien.state.view, hash: location.hash, stored: localStorage.getItem("arien-twin-mode"), boot: document.getElementById("boot").className })')))
    page2.close()
    page3 = ctx.new_page(); boot(page3, url + '?mode=dev'); time.sleep(0.8)
    check('?mode=dev opens the developer view', page3.evaluate('() => __arien.state.mode') == 'dev' and page3.evaluate('() => __arien.state.view') == 'twin')
    page3.close()
    # --- phone width
    page.set_viewport_size({'width': 390, 'height': 844}); time.sleep(2)
    ov = page.evaluate('''() => { const c = document.querySelector("#customer .cu-scroll"), W = c.clientWidth;
        return { d: c.scrollWidth - W, who: [...document.querySelectorAll("#customer *")].filter(e => e.getBoundingClientRect().right > W + 2).slice(0, 5).map(e => e.tagName + "." + e.className + "#" + e.id) }; }''')
    check('no sideways scrolling on a phone', ov['d'] <= 1, json.dumps(ov))
    page.screenshot(path=str(OUT / '06-phone.png'))
    errs = [l for l in logs if 'PAGEERROR' in l or ('error' in l and 'favicon' not in l and 'Cesium' not in l and 'Failed to load resource' not in l)]
    check('no page errors', not errs, ' | '.join(errs[:4]))
    b.close()
fails = [k for k, v in results.items() if not v]
print(f'\n{len(results) - len(fails)}/{len(results)} passed')
sys.exit(1 if fails else 0)
