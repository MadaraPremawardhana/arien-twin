"""Headless check of the Ask box with batteries, inverters and the AI answers service (mocked).
Usage: ARIEN_DEPS=... python3 test/ask_ai_check.py <outdir>"""
import json, sys, time
from pathlib import Path
src_file = Path(__file__).with_name('run_browser.py')
ns = {'__file__': str(src_file)}
argv = sys.argv; sys.argv = [argv[0], argv[1] if len(argv) > 1 else '/tmp/arien-ask-ai', 'none']
exec(src_file.read_text().split('with sync_playwright() as p:')[0], ns)
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parent.parent
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
results = {}
def check(name, cond, detail=''):
    results[name] = bool(cond)
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{detail}]' if detail else ''))
AI = 'https://ask.test.example/ask'
ai_calls = []; ai_mode = {'status': 200}
ANSWER = ('For a **5 kWh** battery and a hybrid inverter, well-known options include:\n\n'
          '- GivEnergy: hybrid inverters and batteries, common with UK installers.\n'
          '- Tesla Powerwall 3: battery with its own inverter.\n'
          '- <img src=x onerror="window.__xss=1"> [click](javascript:alert(1))\n\n'
          'Get two or three quotes from MCS-certified installers.')
def handle(route):
    u = route.request.url
    if u.startswith('https://ask.test.example/'):
        if route.request.method == 'OPTIONS':
            return route.fulfill(status=204, headers={'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS'})
        ai_calls.append(json.loads(route.request.post_data or '{}'))
        if ai_mode['status'] != 200:
            return route.fulfill(status=ai_mode['status'], body=json.dumps({'error': 'the AI service is busy, please try again in a minute'}), headers={'content-type': 'application/json', 'Access-Control-Allow-Origin': '*'})
        body = {'answer': ANSWER, 'sources': [{'title': 'Home batteries | Energy Saving Trust', 'url': 'https://energysavingtrust.org.uk/batteries'}, {'title': 'bad', 'url': 'javascript:alert(1)'}], 'searches': 2, 'model': 'claude-sonnet-5-5'}
        return route.fulfill(status=200, body=json.dumps(body), headers={'content-type': 'application/json', 'Access-Control-Allow-Origin': '*'})
    return ns['handle'](route)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', headless=True, args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--allow-file-access-from-files'])
    ctx = b.new_context(viewport={'width': 1440, 'height': 900}); ctx.route('**/*', handle)
    page = ctx.new_page(); logs = []
    page.on('pageerror', lambda e: logs.append('PAGEERROR ' + str(e)[:400]))
    page.goto((ROOT / 'index.html').as_uri() + '?mode=customer')
    page.wait_for_function('() => window.__arien', timeout=60000)
    page.select_option('#s-src', 'none'); page.click('#s-world')
    page.wait_for_function('() => document.getElementById("step-wx").dataset.state === "active"', timeout=120000)
    page.click('#s-wx')
    page.wait_for_function('() => document.getElementById("boot").classList.contains("gone") && __arien.state.view === "twin"', timeout=240000)
    # --- the Ask panel beside the 3D Home, and requests that change the plan
    def ask_panel(q):
        n = page.evaluate('() => ArienCustomer._state().log.length')
        page.fill('#ap-q', q); page.press('#ap-q', 'Enter')
        page.wait_for_function(f'() => {{ const l = ArienCustomer._state().log; return l.length >= {n + 2} && !l.some(x => x.pending); }}', timeout=240000)
        time.sleep(0.2)
        return page.evaluate(f'() => ArienCustomer._state().log.slice({n + 1})')
    def ask(q):
        n = page.evaluate('() => ArienCustomer._state().log.length')
        page.fill('#cu-q', q); page.press('#cu-q', 'Enter')
        page.wait_for_function(f'() => {{ const l = ArienCustomer._state().log; return l.length >= {n + 2} && !l.some(x => x.pending); }}', timeout=60000)
        time.sleep(0.2)
        return page.evaluate(f'() => ArienCustomer._state().log.slice({n + 1})')
    page.click('#rail button[data-ask]'); time.sleep(0.4)
    check('Ask opens beside the 3D view', page.is_visible('#ask-panel') and page.evaluate('() => __arien.state.view') == 'twin')
    a = ask_panel('Add a 5 kWh battery')
    fin = page.evaluate('() => __arien.state.finance.battery')
    check('“Add a 5 kWh battery” puts it in the plan and says what changed', fin and fin['capacity'] == 5 and 'Added a **5 kWh battery**' in a[0]['text'] and '(was ' in a[0]['text'] and 'price' in a[0]['note'], a[0]['text'][:200] + ' | ' + a[0]['note'])
    a = ask_panel('Is it worth it?')
    check('payback says the battery price is missing', 'not its price' in a[0]['note'], a[0]['note'])
    a = ask_panel('The battery costs £3,500')
    fin = page.evaluate('() => __arien.state.finance.battery')
    check('the battery price is added to the system cost', fin['cost'] == 3500 and '£3,500 included' in a[0]['text'], a[0]['text'][:220])
    cf = page.evaluate('() => { const m = ArienDashboard.metrics(); return { capex: m.cf.capex, share: m.sc.selfUseShare }; }')
    page.click('#rail button[data-view="customer"]')
    page.wait_for_selector('#cu-range .cu-result', timeout=240000); time.sleep(0.8)
    check('My plan shows the battery', '5 kWh battery' in page.inner_text('#cu-hero') and '5 kWh battery' in page.inner_text('#cu-facts'), page.inner_text('#cu-hero')[:120])
    check('Ask panel closes on My plan, where the page has its own', page.is_hidden('#ask-panel'))
    a = ask('Remove the battery')
    check('“Remove the battery” takes it out', page.evaluate('() => __arien.state.finance.battery') is None and 'Took the battery out' in a[0]['text'] and '5 kWh battery' not in page.inner_text('#cu-hero'))
    page.click('#rail button[data-view="twin"]'); time.sleep(0.4)
    page.click('#rail button[data-ask]'); time.sleep(0.3)
    check('the conversation is the same in both places', page.evaluate('() => document.getElementById("ap-log").children.length === document.getElementById("cu-log").children.length && document.getElementById("ap-log").children.length >= 8'))
    page.fill('#ap-q', 'Show me the sun on 21 June'); page.press('#ap-q', 'Enter')
    page.wait_for_function('() => __arien.state.view === "customer" && ArienCustomer._state().sim.playing', timeout=240000)
    check('“Show me the sun on 21 June” from Home opens My plan and plays that day', page.evaluate('() => ArienCustomer._state().sel.start.endsWith("-06-21")'))
    page.click('#cu-play')
    page.evaluate('() => { ArienCustomer._state(); }')
    # --- without a service: sizing from the site's own results
    check('no AI note when no service is set', page.is_hidden('#cu-ai-note'))
    a = ask('What if I install batteries and inverter system?')
    t = a[0]['text']
    check('battery and inverter sizing answered from the results', 'kWh battery' in t and 'kW**' in t and 'inverter' in t and ('G98' in t or 'G99' in t), t[:300])
    rows = page.evaluate('() => [...document.querySelectorAll("#cu-log .cu-table")].pop().querySelectorAll("tbody tr").length')
    pick = page.evaluate('() => { const t = [...document.querySelectorAll("#cu-log .cu-table")].pop(); const r = t.querySelector("tr.pick"); return r ? r.textContent : ""; }')
    check('a table of battery sizes with the pick marked', rows == 6 and 'kWh' in pick, f'{rows} rows, pick {pick}')
    year = page.evaluate('() => ArienCustomer._year()')
    st = page.evaluate('''() => { const y = __arien.state.yieldRes.h, h = __arien.state.yieldRes.hourly, F = window.ArienFinance, a = { ...F.DEFAULTS, ...__arien.state.finance };
        const load = F.loadProfile(h.times.map(t => t - 3600000), a.annualUse, h.utcOffset), pv = h.kwh.map(v => v * (1 - a.systemLosses / 100));
        const b = F.batteryOptions(pv, load, a); return { best: b.best && b.best.capacity, share: b.best && Math.round(b.best.selfShare * 100) }; }''')
    check('the answer matches the sizing worked out again in the page', st['best'] is not None and f"{st['best']:g} kWh battery" in t.replace('**', '') and f"{st['share']}%" in t, json.dumps(st))
    a = ask('Can you recommend several consumer brands for inverter and batteries?')
    g = page.evaluate('() => { const l = [...document.querySelectorAll("#cu-log .cu-guide")].pop(); return l ? [...l.querySelectorAll("li")].map(li => [li.querySelector("b").textContent, li.querySelector("a").href, li.querySelector("a").rel]) : []; }')
    check('brands without a service: the built-in product guide, alphabetical, with makers\' links', len(g) >= 5 and [x[0] for x in g] == sorted([x[0] for x in g], key=str.lower) and all(x[1].startswith('https://') and 'noopener' in x[2] for x in g) and len(ai_calls) == 0, json.dumps([x[0] for x in g]))
    check('the guide says it is neutral, dated, and to get MCS quotes', 'alphabetical order' in a[0]['text'] and 'December 2026' in a[0]['note'] and 'MCS-certified' in a[0]['note'] and '£4,600' in a[0]['note'], a[0]['note'])
    page.locator('#cu-log [data-handoff]').last.click(); time.sleep(0.5)
    h = page.evaluate('() => ArienCustomer._handoff()')
    check('“copy for your own AI assistant” gives the question with the plan’s figures, no address', 'My question: Can you recommend several' in h and 'kW' in h and 'p per kWh' in h and 'Buckingham' not in h and '51.9' not in h, h[:200])
    # --- with a service
    page.evaluate(f'() => localStorage.setItem("arien-ask-endpoint", "{AI}")')
    a = ask('Can you recommend several consumer brands for inverter and batteries?')
    check('brands with a service: the sizes, then an AI answer', len(a) == 2 and not a[0].get('ai') and a[1].get('ai') and 'GivEnergy' in a[1]['text'], json.dumps([x.get('ai') for x in a]))
    c = ai_calls[-1]
    check('the AI gets the question, the plan and the sizing', c['question'].startswith('Can you recommend') and c['context']['plan']['panels'] > 0 and c['context']['battery_sizing']['recommended_kwh'] == st['best'] and c['context']['inverter_sizing']['recommended_kw'] > 0, json.dumps(c['context'])[:300])
    check('no name or address, position rounded to 0.1°', 'name' not in json.dumps(c['context']).lower().replace('"panel"', '') and all(abs(v * 10 - round(v * 10)) < 1e-9 for v in c['context']['place'].values()), json.dumps(c['context']['place']))
    check('earlier questions go with it (the last three), not the one being asked', [h['q'][:12] for h in c['history']][-2:] == ['What if I in', 'Can you reco'] and len(c['history']) == 3, json.dumps([h['q'] for h in c['history']]))
    check('the twin’s own sizing answer goes with a brands question', 'kWh battery' in (c['context'].get('twin_answer') or ''), str(c['context'].get('twin_answer'))[:120])
    last = page.evaluate('() => { const m = [...document.querySelectorAll("#cu-log .cu-msg.ai")].pop(); return { html: m.innerHTML, links: [...m.querySelectorAll("a")].map(a => [a.getAttribute("href"), a.target, a.rel]), lis: m.querySelectorAll("ul li").length }; }')
    check('AI answer shows its sources as links that open safely', last['links'] == [['https://energysavingtrust.org.uk/batteries', '_blank', 'noopener noreferrer nofollow']], json.dumps(last['links']))
    check('AI text is shown as text: no injected HTML or script links', '<img' not in last['html'] and 'javascript:' not in last['html'] and not page.evaluate('() => window.__xss') and last['lis'] == 3, last['html'][:200])
    check('the AI note is shown once a service is set', page.evaluate('() => (ArienCustomer.show(), true)') and page.wait_for_selector('#cu-ai-note:not([hidden])', timeout=120000) is not None)
    page.wait_for_selector('#cu-range .cu-result', timeout=120000); time.sleep(0.5)
    n = len(ai_calls)
    a = ask('Should I get a heat pump too?')
    check('a question the rules cannot answer goes straight to the AI', len(a) == 1 and a[0].get('ai') and len(ai_calls) == n + 1, json.dumps(a)[:200])
    n = len(ai_calls)
    a = ask('How much will I save?')
    check('questions the twin can answer do not use the AI', len(ai_calls) == n and '£' in a[0]['text'])
    ai_mode['status'] = 503
    a = ask('Which battery should I buy?')
    check('a failing service gives a plain message', a[-1].get('error') and 'try again' in a[-1]['text'], a[-1]['text'])
    ai_mode['status'] = 200
    page.locator('#cu-ask').scroll_into_view_if_needed(); time.sleep(0.3)
    page.evaluate('() => { const l = document.getElementById("cu-log"); const m = [...l.querySelectorAll(".cu-msg.ai")]; m[m.length - 1].scrollIntoView({ block: "center" }); }'); time.sleep(0.3)
    page.screenshot(path=str(OUT / 'ask-ai.png'))
    # --- admin setting
    page.keyboard.press('Alt+KeyM'); time.sleep(0.6)
    page.click('#rail button[data-panel="world"]'); page.click('#w-admin'); time.sleep(0.4)
    page.fill('#ad-ai', AI + '2'); page.click('#ad-ai-try')
    check('Try it here sets the address for this browser', page.evaluate('() => localStorage.getItem("arien-ask-endpoint")') == AI + '2' and 'This browser now uses' in page.inner_text('#ad-status'))
    page.fill('#ad-ai', 'http://example.com/ask'); page.click('#ad-ai-try')
    check('admin refuses an address without https', 'https' in page.inner_text('#ad-status') and page.evaluate('() => localStorage.getItem("arien-ask-endpoint")') == AI + '2')
    page.fill('#ad-ai', ''); page.click('#ad-ai-try')
    check('emptying it switches this browser back to the published setting', page.evaluate('() => localStorage.getItem("arien-ask-endpoint")') is None)
    page.fill('#ad-ai', AI)
    with page.expect_download() as dl: page.click('#ad-download')
    cfg = json.loads(Path(dl.value.path()).read_text())
    check('the address is published with the site settings', cfg.get('ai', {}).get('endpoint') == AI, json.dumps(cfg.get('ai')))
    errs = [l for l in logs if 'PAGEERROR' in l]
    check('no page errors', not errs, ' | '.join(errs[:3]))
    b.close()
fails = [k for k, v in results.items() if not v]
print(f'\n{len(results) - len(fails)}/{len(results)} passed')
sys.exit(1 if fails else 0)
