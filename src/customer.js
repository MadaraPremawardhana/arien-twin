/* ARIEN Customer view — the plain-language face of the twin for homeowners: what the plan makes and saves,
 * the plan from above, any dates (past, forecast or typical weather) with a sun-and-shadow simulation, and
 * questions answered from the customer's own results (ArienAsk). The models and settings stay in the
 * developer view. Browser: window.ArienCustomer. */
(function (root) {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const HR = 3600000, DAY = 86400000;
  let api = null, S = null, F = null, A = null, Ch = null;
  let metrics = null, range = null, sel = null, token = 0, rangeToken = 0, lastKey = '', busy = false;
  const sim = { day: 0, t: null, playing: false, all: true, speed: 1, raf: 0, lastFrame: 0, lastDraw: 0, chart: null, plan: null, sunrise: null, sunset: null };
  const log = []; // questions and answers kept while the page is open

  const num = (v, d = 0) => v == null || !isFinite(v) ? '—' : Number(v).toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d });
  const gbp = (v) => (v < 0 ? '−' : '') + '£' + num(Math.abs(v), Math.abs(v) < 10 ? 2 : 0);
  const kwh = (v) => num(v, v < 10 ? 1 : 0);
  const esc = (s) => api.escapeHtml(String(s));
  const bold = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  const pad = (n) => String(n).padStart(2, '0');
  const local = (t) => new Date(t + api.offsetAt(t));
  const hhmm = (t) => { const d = local(t); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
  const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], WDL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const isoParts = (iso) => { const d = new Date(iso + 'T00:00:00Z'); return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), wd: d.getUTCDay() }; };
  const dayShort = (iso) => { const p = isoParts(iso); return `${WD[p.wd]} ${p.d} ${api.MONTHS[p.m]}`; };
  const dayLong = (iso) => { const p = isoParts(iso), cy = isoParts(today()).y; return `${WDL[p.wd]} ${p.d} ${api.MONTHS[p.m]}${p.y !== cy ? ' ' + p.y : ''}`; };
  const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
  const today = () => api.localIso(Date.now());
  const rangeLabel = (a, b) => A.labelRange(Date.parse(a + 'T00:00:00Z'), Date.parse(b + 'T00:00:00Z'), Date.parse(today() + 'T00:00:00Z'));
  const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  const compass = (deg) => COMPASS[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
  const sky = (c) => c == null ? '' : c < 20 ? 'Sunny' : c < 45 ? 'Mostly sunny' : c < 70 ? 'Mixed' : c < 90 ? 'Cloudy' : 'Overcast';
  const KIND = { forecast: 'Forecast', recorded: 'Recorded weather', typical: 'Typical weather' };
  const ICON = {
    sun: '<svg viewBox="0 0 24 24" class="wx"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.6M12 18.9v2.6M2.5 12h2.6M18.9 12h2.6M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/></svg>',
    part: '<svg viewBox="0 0 24 24" class="wx"><circle cx="9" cy="9" r="3.4"/><path d="M9 2.8v1.6M2.8 9h1.6M4.6 4.6l1.1 1.1M13.4 4.6l-1.1 1.1"/><path class="cl" d="M8 19.5h9.5a3.5 3.5 0 0 0 .3-7 4.6 4.6 0 0 0-8.8 1.2A2.9 2.9 0 0 0 8 19.5z"/></svg>',
    cloud: '<svg viewBox="0 0 24 24" class="wx"><path class="cl" d="M6.5 19h11a4 4 0 0 0 .4-8 5.5 5.5 0 0 0-10.6 1.4A3.3 3.3 0 0 0 6.5 19z"/></svg>'
  };
  const icon = (c) => c == null ? '' : c < 35 ? ICON.sun : c < 75 ? ICON.part : ICON.cloud;

  // ---------------------------------------------------------------- the year (from the dashboard's figures)
  function friendlyCause(label) {
    if (/other panels/i.test(label)) return 'your other rows of panels';
    const m = label.match(/^(.*?) [\d.]+ m, ([\d.]+ m) ([a-z-]+)$/i); // "Broadleaf tree 9.0 m, 14 m south-east"
    if (m) return `the ${m[1].charAt(0).toLowerCase() + m[1].slice(1)} ${m[2]} to the ${m[3]}`;
    if (/3d|tiles|skyline/i.test(label)) return 'buildings and trees around the site';
    return 'the ' + label.charAt(0).toLowerCase() + label.slice(1);
  }
  function year() {
    const m = metrics; if (!m) return null;
    const a = m.a, gen = m.y1.generation;
    return { kwh: gen, specific: gen / Math.max(m.kwp, 1e-6), savings: m.y1.selfSaving + m.y1.exportIncome - a.maintenance, selfSaving: m.y1.selfSaving, exportIncome: m.y1.exportIncome,
      selfShare: m.sc.selfUseShare, payback: m.cf.payback, lifetime: m.cf.lifetime, net: m.life.net, capex: m.cf.capex, co2kg: gen * a.carbonFactor,
      batteryNoCost: !!(battery() && !(battery().cost > 0)), shadingPct: m.y.shadingLoss || 0, shadingBy: (m.y.shadingBy || []).map(r => ({ label: friendlyCause(r.label), kwh: r.kwh })), monthly: m.monthly,
      battery: { capacity: 5, selfShare: m.scBatt.selfUseShare, extraKwh: Math.max(0, (m.scBatt.selfUseShare - m.sc.selfUseShare) * gen) } };
  }
  /** Battery and inverter sizes from the year of hourly results (computed once per set of results) */
  let storageMemo = null;
  function storage() {
    const y = S.yieldRes, m = metrics; if (!y || !y.hourly || !m) return null;
    const key = resultKey(); if (storageMemo && storageMemo.key === key) return storageMemo.v;
    const h = y.hourly, a = m.a, starts = h.times.map(t => t - HR);
    const load = F.loadProfile(starts, a.annualUse, h.utcOffset), pvAc = h.kwh.map(v => v * (1 - a.systemLosses / 100));
    const v = { battery: F.batteryOptions(pvAc, load, a), inverter: F.inverterOptions(h.kwh, m.kwp) };
    storageMemo = { key, v }; return v;
  }
  /** What the plan is, in words */
  function planFacts() {
    const d = api.designSummary(), g = d.groups;
    const facings = [...new Set(g.map(x => compass(x.azimuth)))];
    return { panels: d.panels, kwp: d.kwp, groups: g, facing: facings.length ? facings.slice(0, 2).join(' and ') + (facings.length > 2 ? ` (and ${facings.length - 2} more)` : '') : '',
      tilt: g.length === 1 || new Set(g.map(x => Math.round(x.tilt))).size === 1 ? Math.round(g[0].tilt) : null, mount: g.length === 1 ? g[0].mount : null };
  }
  /** Value of the energy in a range: matched hour by hour against a typical home's use */
  const battery = () => (S.finance && S.finance.battery) || null;
  function rangeValue(r) {
    const a = metrics ? metrics.a : api.finAssume();
    const pv = [], load = [];
    for (let k = 0; k < r.hours.kw.length; k++) { const t = r.hours.t0 + (k + 0.5) * HR; pv.push(r.hours.kw[k]); load.push(F.loadAt(t, a.annualUse, api.offsetAt(t))); }
    const sc = F.selfConsumption(pv, load, battery());
    const self = sc.selfUsed * a.importPrice / 100, exp = sc.exported * a.exportPrice / 100;
    return { total: self + exp, self, export: exp, selfShare: sc.selfUseShare };
  }

  // ---------------------------------------------------------------- shell
  function header() {
    const d = S.arrays.length ? planFacts() : null;
    $('#cu-site').textContent = api.siteLabel();
    $('#cu-sub').textContent = d ? `${num(d.panels)} panel${d.panels === 1 ? '' : 's'} · ${num(d.kwp, 2)} kW${S.site.name ? ' · ' + S.site.name.split(',').slice(0, 2).join(',') : ''}` : (S.site.name || '');
    const list = api.listSites(), wrap = $('#cu-site-pick-wrap'), pick = $('#cu-site-pick');
    wrap.hidden = list.length < 2;
    if (list.length >= 2) {
      const cur = api.openSiteId();
      pick.innerHTML = (cur ? '' : '<option value="" selected>This design (not saved)</option>') + list.map(x => `<option value="${esc(x.id)}"${x.id === cur ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
    }
  }
  function shell() {
    $('#cu-body').innerHTML = `
      <section class="cu-card cu-hero" id="cu-hero"></section>
      <div class="cu-row">
        <section class="cu-card cu-plan" id="cu-plan"><header class="cu-card-head"><h3>Your plan from above</h3></header><div class="cu-plan-wrap" id="cu-plan-svg"></div><ul class="cu-facts" id="cu-facts"></ul></section>
        <section class="cu-card cu-dates" id="cu-dates">
          <header class="cu-card-head"><h3>Pick any dates</h3><span class="cu-hint">past, this week or ahead</span></header>
          <div class="cu-pick">
            <label>From <input type="date" id="cu-from" min="1950-01-01"></label>
            <label>To <input type="date" id="cu-to" min="1950-01-01"></label>
          </div>
          <div class="cu-chips" id="cu-presets"></div>
          <div id="cu-range"></div>
        </section>
      </div>
      <section class="cu-card cu-sun" id="cu-sun"></section>
      <section class="cu-card cu-ask" id="cu-ask">
        <header class="cu-card-head"><h3>Ask about your solar</h3><span class="cu-hint" id="cu-ask-hint">answered from your own results</span></header>
        ${askMarkup('cu')}
      </section>
      <details class="cu-card cu-how" id="cu-how"><summary>How this is worked out</summary><div id="cu-how-body"></div></details>`;
    const presets = [['Today', 'today'], ['Next 7 days', 'next7'], ['Last 7 days', 'last7'], ['This month', 'month'], ['Last month', 'lastmonth'], ['Last 12 months', 'last12'], ['Next 12 months', 'next12']];
    $('#cu-presets').innerHTML = presets.map(([l, k]) => `<button type="button" class="chip" data-preset="${k}">${l}</button>`).join('');
    $$('#cu-presets [data-preset]').forEach(b => { b.onclick = () => { const r = preset(b.dataset.preset); setRange(r[0], r[1]); }; });
    const onDate = () => { clearTimeout(onDate.t); onDate.t = setTimeout(() => { const a = $('#cu-from').value, b = $('#cu-to').value; if (a && b) setRange(a, b); }, 350); };
    $('#cu-from').addEventListener('change', onDate); $('#cu-to').addEventListener('change', onDate);
    wireAsk('cu');
    if (api.aiEndpoint()) $('#cu-ask-hint').textContent = 'answered from your own results, and the web when needed';
  }
  function preset(k) {
    const t = today(), p = isoParts(t);
    const iso = (y, m, d) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
    switch (k) {
      case 'today': return [t, t];
      case 'last7': return [addDays(t, -7), addDays(t, -1)];
      case 'month': return [iso(p.y, p.m, 1), iso(p.y, p.m + 1, 0)];
      case 'lastmonth': return [iso(p.y, p.m - 1, 1), iso(p.y, p.m, 0)];
      case 'last12': return [addDays(t, -365), addDays(t, -1)];
      case 'next12': return [t, addDays(t, 364)];
      default: return [t, addDays(t, 6)];
    }
  }

  // ---------------------------------------------------------------- overview
  function hero() {
    const y = year(), d = planFacts(), a = metrics.a;
    const pb = y.payback ? `${num(y.payback, 1)} <small>years</small>` : '<small>not within</small> ' + num(y.lifetime) + ' <small>years</small>';
    $('#cu-hero').innerHTML = `
      <p class="cu-eyebrow">Your solar plan</p>
      <h2 class="cu-headline">${num(d.panels)} solar panels${battery() ? ` and a ${num(battery().capacity, battery().capacity % 1 ? 1 : 0)} kWh battery` : ''} should make about <b>${num(y.kwh)} kWh</b> a year and save you around <b>${gbp(y.savings)}</b> a year.</h2>
      <div class="cu-tiles">
        <div class="cu-tile"><span class="cu-tile-label">Makes in a year</span><span class="cu-tile-value">${num(y.kwh)} <small>kWh</small></span><span class="cu-tile-sub">${num(y.kwh / Math.max(a.annualUse, 1) * 100)}% of what a typical home uses</span></div>
        <div class="cu-tile"><span class="cu-tile-label">Saves in a year</span><span class="cu-tile-value">${gbp(y.savings)}</span><span class="cu-tile-sub">${gbp(y.selfSaving)} off your bills, ${gbp(y.exportIncome)} from selling the rest</span></div>
        <div class="cu-tile"><span class="cu-tile-label">Pays for itself in</span><span class="cu-tile-value">${pb}</span><span class="cu-tile-sub">${battery() && !(battery().cost > 0) ? 'not counting the battery’s price: tell Ask what you were quoted' : y.payback ? `then about ${gbp(y.net)} better off over ${num(y.lifetime)} years` : `an installer’s quote may change this`}</span></div>
        <div class="cu-tile"><span class="cu-tile-label">CO₂ avoided</span><span class="cu-tile-value">${num(y.co2kg / 1000, 2)} <small>tonnes a year</small></span><span class="cu-tile-sub">by using less grid electricity</span></div>
      </div>
      <p class="cu-small">Estimates for the first year, using last year’s weather at your site and today’s prices (${num(a.importPrice, 1)}p per kWh to buy, ${num(a.exportPrice, 1)}p to sell). Installed cost about ${gbp(y.capex)}.</p>`;
  }

  // ---------------------------------------------------------------- the plan from above (also the stage for the sun simulation)
  function planSvg(id, withSun) {
    const P = api.plan(), pts = [];
    P.panels.forEach(p => pts.push(...p.pts)); P.zones.forEach(z => pts.push(...z.poly));
    P.objects.forEach(o => { if (o.round) pts.push([o.round.c[0] - o.round.r, o.round.c[1] - o.round.r], [o.round.c[0] + o.round.r, o.round.c[1] + o.round.r]); else if (o.pts) pts.push(...o.pts); });
    if (!pts.length) pts.push([-5, -5], [5, 5]);
    let x0 = Math.min(...pts.map(p => p[0])), x1 = Math.max(...pts.map(p => p[0])), y0 = Math.min(...pts.map(p => p[1])), y1 = Math.max(...pts.map(p => p[1]));
    const padM = Math.max(3, Math.max(x1 - x0, y1 - y0) * (withSun ? 0.28 : 0.12));
    x0 -= padM; x1 += padM; y0 -= padM; y1 += padM;
    const w = x1 - x0, h = y1 - y0, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, u = Math.max(w, h) / 100;
    const P2 = (p) => `${p[0].toFixed(2)},${(-p[1]).toFixed(2)}`;
    const poly = (ps) => ps.map(P2).join(' ');
    const objs = P.objects.map((o, i) => {
      const cls = `obj ${o.category}`;
      const tip = `<title>${esc(o.label)}, ${num(o.height, 1)} m tall</title>`;
      return o.round ? `<circle class="${cls}" cx="${o.round.c[0].toFixed(2)}" cy="${(-o.round.c[1]).toFixed(2)}" r="${o.round.r.toFixed(2)}" data-oi="${i}">${tip}</circle>` : `<polygon class="${cls}" points="${poly(o.pts)}" data-oi="${i}">${tip}</polygon>`;
    }).join('');
    const zones = P.zones.map(z => `<polygon class="zone" points="${poly(z.poly)}"/>`).join('');
    const panels = P.panels.map(p => `<polygon class="pv" data-ai="${p.ai}" data-pi="${p.pi}" points="${poly(p.pts)}"/>`).join('');
    // scale bar: a round number of metres about a fifth of the width
    const bar = [1, 2, 5, 10, 20, 50, 100].find(v => v >= w / 6) || 100;
    const sx = x0 + 3 * u, sy = -(y0 + 3 * u);
    const north = `<g class="north" transform="translate(${(x1 - 6 * u).toFixed(2)},${(-(y1 - 7 * u)).toFixed(2)})"><path d="M0,${-4 * u} L${2.2 * u},${2.4 * u} L0,${1.2 * u} L${-2.2 * u},${2.4 * u}Z"/><text y="${6.6 * u}" font-size="${3.4 * u}">N</text></g>`;
    const under = withSun ? `<rect class="dusk" x="${x0}" y="${-y1}" width="${w}" height="${h}" opacity="0"/><g class="shadows" opacity="0.42"></g>` : '';
    const over = withSun ? `<g class="sunray"><line x1="${cx}" y1="${-cy}" x2="${cx}" y2="${-cy}" stroke-width="${0.45 * u}"/><circle r="${2.6 * u}" cx="${cx}" cy="${-cy}"/></g>` : '';
    const svg = `<svg id="${id}" class="cu-plan-svg" viewBox="${x0.toFixed(2)} ${(-y1).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Your panels and what is around them, seen from above">
      <rect class="ground" x="${x0}" y="${-y1}" width="${w}" height="${h}"/>${zones}${under}${objs}${panels}${over}${north}
      <g class="scale"><line x1="${sx}" y1="${sy}" x2="${sx + bar}" y2="${sy}" stroke-width="${0.5 * u}"/><text x="${sx + bar / 2}" y="${sy - 1.4 * u}" font-size="${3 * u}">${bar} m</text></g></svg>`;
    return { svg, P, view: { x0, x1, y0, y1, cx, cy, u, w, h } };
  }
  function plan() {
    const r = planSvg('cu-plan-static', false), d = planFacts();
    $('#cu-plan-svg').innerHTML = r.svg;
    const objs = r.P.objects;
    const lines = [`<li><b>${num(d.panels)} panels</b>, ${num(d.kwp, 2)} kW in total</li>`];
    if (battery()) lines.push(`<li>A <b>${num(battery().capacity, battery().capacity % 1 ? 1 : 0)} kWh battery</b>${battery().cost > 0 ? `, ${gbp(battery().cost)} installed` : ''}</li>`);
    d.groups.forEach(g => lines.push(`<li>${d.groups.length > 1 ? esc(g.label) + ': ' : ''}${num(g.panels)} panel${g.panels === 1 ? '' : 's'} facing <b>${compass(g.azimuth)}</b>, tilted ${num(g.tilt)}°${g.mount ? ' · ' + esc(g.mount.toLowerCase()) : ''}</li>`));
    if (objs.length) lines.push(`<li>Around them: ${objs.slice(0, 4).map(o => `${esc(o.label.split(' · ')[0].toLowerCase())} (${num(o.height, 1)} m)`).join(', ')}${objs.length > 4 ? ` and ${objs.length - 4} more` : ''}</li>`);
    else lines.push('<li>Nothing around the panels has been added that could shade them.</li>');
    $('#cu-facts').innerHTML = lines.join('');
  }

  // ---------------------------------------------------------------- dates
  async function setRange(a, b, opts = {}) {
    if (!a || !b) return;
    if (b < a) [a, b] = [b, a];
    const n = (Date.parse(b) - Date.parse(a)) / DAY + 1;
    if (n > 366) { b = addDays(a, 365); toast('That is more than a year, so it shows the first 12 months.'); }
    sel = { start: a, end: b };
    $('#cu-from').value = a; $('#cu-to').value = b;
    $$('#cu-presets [data-preset]').forEach(x => { const r = preset(x.dataset.preset); x.classList.toggle('on', r[0] === a && r[1] === b); });
    const my = ++rangeToken;
    const box = $('#cu-range');
    box.innerHTML = `<p class="cu-status"><span class="spinner"></span> <span id="cu-range-msg">Working out ${esc(rangeLabel(a, b))}…</span></p>`;
    try {
      const r = await api.simulateRange(a, b, (m) => { if (my === rangeToken && $('#cu-range-msg')) $('#cu-range-msg').textContent = m; });
      if (my !== rangeToken) return r;
      range = r; range.label = rangeLabel(a, b);
      results();
      const keep = opts.day && range.days.findIndex(d => d.date === opts.day);
      simShow(keep >= 0 ? keep : defaultDay());
      return r;
    } catch (e) {
      if (my !== rangeToken) return null;
      range = null;
      box.innerHTML = `<p class="cu-status err">Could not work out ${esc(rangeLabel(a, b))}: ${esc(e.message || e)}. <button class="link" type="button" id="cu-retry">Try again</button></p>`;
      $('#cu-retry').onclick = () => setRange(a, b);
      $('#cu-sun').innerHTML = '';
      throw e;
    }
  }
  function defaultDay() {
    const t = today(), i = range.days.findIndex(d => d.date === t);
    if (i >= 0) return i;
    let best = 0; range.days.forEach((d, k) => { if (d.kwh > range.days[best].kwh) best = k; });
    return range.days.length > 14 ? best : 0;
  }
  function tense(r) {
    const v = A.verbFor(r, Date.now(), api.offsetAt(Date.now()));
    return v === 'would have made' ? 'would have made' : v === 'should make' ? 'should make' : 'would make';
  }
  function results() {
    const r = range, v = rangeValue(r), kinds = new Set(r.days.map(d => d.kind)), one = r.days.length === 1;
    const kindTags = [...kinds].map(k => `<span class="cu-kind ${k}">${KIND[k]}</span>`).join('');
    const note = kinds.has('typical') ? 'Dates beyond the 7-day forecast use typical weather for the time of year: a guide, not a forecast.' : kinds.has('forecast') && kinds.size === 1 ? 'From the weather forecast, which is less certain a few days ahead.' : '';
    const days = r.days.length <= 14 ? `<div class="cu-days">${r.days.map((d, i) => `<button type="button" class="cu-day${d.kind === 'typical' ? ' typical' : ''}" data-day="${i}" title="${esc(dayLong(d.date))}: ${kwh(d.kwh)} kWh${d.cloud != null ? ', ' + sky(d.cloud).toLowerCase() : ''}"><span class="cu-day-name">${d.date === today() ? 'Today' : dayShort(d.date)}</span>${icon(d.cloud)}<span class="cu-day-kwh">${kwh(d.kwh)}<small> kWh</small></span><span class="cu-day-sky">${sky(d.cloud)}</span></button>`).join('')}</div>` : '';
    $('#cu-range').innerHTML = `
      <div class="cu-result">
        <div class="cu-result-big"><b>${kwh(r.kwh)}</b> <small>kWh</small></div>
        <div class="cu-result-text"><p>${esc(r.label)}: your panels ${tense(r)} about <b>${kwh(r.kwh)} kWh</b>${one ? '' : `, ${num(r.kwh / r.days.length, 1)} kWh a day on average`}, worth roughly <b>${gbp(v.total)}</b>.</p>
          <p class="cu-small">${kindTags} ${esc(note)}</p></div>
      </div>
      ${days}
      <div class="cu-chart${one ? ' tall' : ''}"><canvas id="cu-range-chart"></canvas></div>
      <p class="cu-small cu-chart-hint">${one ? 'Power through the day, with cloud cover and a typical home’s use.' : r.days.length > 62 ? 'Click a month to look at it in detail.' : 'Click a day to watch the sun on it below.'}</p>`;
    $$('#cu-range [data-day]').forEach(b => { b.onclick = () => { simShow(+b.dataset.day); $('#cu-sun').scrollIntoView({ behavior: 'smooth', block: 'start' }); }; });
    rangeChart();
  }
  function rangeChart() {
    const r = range, P = Ch.PALETTE(), cv = $('#cu-range-chart'); if (!cv || !Ch) return;
    if (r.days.length === 1) { dayChart(cv, 0, false); return; }
    let labels, values, colors, pick;
    if (r.days.length > 62) {
      const months = new Map();
      r.days.forEach(d => { const k = d.date.slice(0, 7); const m = months.get(k) || { kwh: 0, kinds: new Set(), first: d.date, last: d.date }; m.kwh += d.kwh; m.kinds.add(d.kind); m.last = d.date; months.set(k, m); });
      const list = [...months.values()];
      labels = list.map(m => { const p = isoParts(m.first); return api.MONTHS[p.m] + (p.y !== isoParts(today()).y ? ' ' + String(p.y).slice(2) : ''); });
      values = list.map(m => m.kwh); colors = list.map(m => m.kinds.has('typical') && m.kinds.size === 1 ? 'rgba(243,178,60,0.45)' : P.sun);
      pick = (i) => setRange(list[i].first, list[i].last);
    } else {
      labels = r.days.map(d => d.date === today() ? 'Today' : r.days.length > 14 ? String(isoParts(d.date).d) : dayShort(d.date));
      values = r.days.map(d => d.kwh); colors = r.days.map(d => d.kind === 'typical' ? 'rgba(243,178,60,0.45)' : P.sun);
      pick = (i) => { simShow(i); $('#cu-sun').scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    }
    const c = Ch.bars(cv, { labels, values, color: colors, unit: 'kWh', yTitle: 'kWh', decimals: 1, valueLabels: values.length <= 14, label: 'Solar energy' });
    if (!c) return;
    c.options.onClick = (e, els) => { if (els && els.length) pick(els[0].index); };
    c.options.onHover = (e, els) => { cv.style.cursor = els && els.length ? 'pointer' : 'default'; };
    c.update('none');
  }
  /** Power through one day of the range on a canvas (with an optional moving marker for the simulation) */
  function dayChart(cv, i, marker) {
    const d = range.days[i], a = metrics ? metrics.a : api.finAssume();
    const k0 = Math.round((d.t0 - range.hours.t0) / HR), k1 = Math.round((d.t1 - range.hours.t0) / HR);
    const xs = [], ys = [], cloud = [];
    for (let k = k0; k < k1; k++) { xs.push(range.hours.t0 + (k + 0.5) * HR); ys.push(range.hours.kw[k] || 0); cloud.push(range.hours.cloud[k]); }
    const nowT = Date.now();
    return Ch.dayCurve(cv, { xs, ys, cloud: cloud.some(v => v != null) ? cloud.map(v => v ?? 0) : null, load: xs.map(t => F.loadAt(t, a.annualUse, api.offsetAt(t))), xMin: d.t0, xMax: d.t1, offsetMs: api.offsetAt(d.t0 + 12 * HR),
      now: !marker && nowT >= d.t0 && nowT < d.t1 ? nowT : null });
  }

  // ---------------------------------------------------------------- sun simulation
  /** Power (kW) at time t, between the hourly values */
  function powerAt(t) {
    const x = (t - range.hours.t0) / HR - 0.5, k = Math.floor(x), f = x - k, kw = range.hours.kw;
    const a = kw[Math.max(0, Math.min(kw.length - 1, k))] || 0, b = kw[Math.max(0, Math.min(kw.length - 1, k + 1))] || 0;
    return Math.max(0, a + (b - a) * f);
  }
  function energySoFar(i, t) {
    const d = range.days[i]; let e = 0;
    for (let k = Math.round((d.t0 - range.hours.t0) / HR); ; k++) { const h0 = range.hours.t0 + k * HR; if (h0 >= t || h0 >= d.t1) break; e += (range.hours.kw[k] || 0) * Math.min(1, (t - h0) / HR); }
    return e;
  }
  /** Sunrise and sunset by scanning the day every 5 minutes (null when the sun stays down or up) */
  function sunTimes(d) {
    let rise = null, set = null, prev = null;
    for (let t = d.t0; t <= d.t1; t += 300000) {
      const up = api.PH.solarPosition(t, S.site.lat, S.site.lon).alt > -0.0145;
      if (prev === false && up && rise == null) rise = t;
      if (prev === true && !up) set = t;
      prev = up;
    }
    return { rise, set };
  }
  function simShow(i) {
    if (!range || !range.days.length) return;
    sim.day = Math.max(0, Math.min(range.days.length - 1, i));
    const d = range.days[sim.day], st = sunTimes(d);
    sim.sunrise = st.rise ?? d.t0; sim.sunset = st.set ?? d.t1;
    const nowT = Date.now();
    sim.t = nowT >= sim.sunrise && nowT <= sim.sunset ? nowT : d.peakAt && d.kwh > 0.01 ? d.peakAt : (sim.sunrise + sim.sunset) / 2;
    const stage = planSvg('cu-sun-svg', true);
    sim.view = stage.view; sim.objects = stage.P.objects;
    const dayLen = sim.sunset - sim.sunrise;
    $('#cu-sun').innerHTML = `
      <header class="cu-card-head"><h3>Watch the sun</h3><span class="cu-hint">where the sun is and what it lights, for any day you picked</span></header>
      <div class="cu-sim-bar">
        <button class="btn primary cu-play" id="cu-play" type="button" aria-label="Play">${sim.playing ? 'Pause' : 'Play'}</button>
        <div class="cu-sim-day"><button class="icon-btn" id="cu-prev" type="button" title="Day before" aria-label="Day before">‹</button>
          <input type="date" id="cu-simday" min="${range.start}" max="${range.end}" value="${d.date}" aria-label="Day to simulate">
          <button class="icon-btn" id="cu-next" type="button" title="Next day" aria-label="Next day">›</button></div>
        <label class="cu-sim-opt">Speed <select id="cu-speed"><option value="0.33">Slow</option><option value="1">Normal</option><option value="3">Fast</option></select></label>
        <label class="cu-sim-opt"><input type="checkbox" id="cu-all"${sim.all ? ' checked' : ''}> Keep going through all the days</label>
      </div>
      <div class="cu-sim-time"><span>${st.rise != null ? 'Sunrise ' + hhmm(st.rise) : 'No sunrise'}</span>
        <input type="range" id="cu-slider" min="${sim.sunrise}" max="${sim.sunset}" step="60000" value="${sim.t}" aria-label="Time of day">
        <span>${st.set != null ? 'Sunset ' + hhmm(st.set) : 'No sunset'}</span></div>
      <div class="cu-sim">
        <div class="cu-sim-stage">${stage.svg}
          <div class="cu-legend"><span><i class="sw lit"></i>In sun</span><span><i class="sw shade"></i>In shade</span><span><i class="sw off"></i>Sun behind the panel or down</span><span><i class="sw shadowsw"></i>Shadow</span></div>
          <svg class="cu-arc" id="cu-arc" viewBox="0 0 480 96" aria-label="The sun's height through that day, with the longest and shortest days for comparison"></svg></div>
        <div class="cu-sim-side">
          <div class="cu-stats" id="cu-stats"></div>
          <div class="cu-chart cu-sim-chart"><canvas id="cu-sim-chart"></canvas><div class="cu-marker" id="cu-marker"></div></div>
          <p class="cu-small">${esc(dayLong(d.date))} · ${dayLen > 0 ? `${Math.floor(dayLen / HR)} h ${Math.round(dayLen % HR / 60000)} min of daylight` : 'no daylight'} · ${KIND[d.kind]}${d.cloud != null ? ' · ' + sky(d.cloud).toLowerCase() : ''}</p>
        </div>
      </div>`;
    $('#cu-speed').value = String(sim.speed);
    $('#cu-play').onclick = () => (sim.playing ? pause() : play());
    $('#cu-prev').onclick = () => { if (sim.day > 0) simShow(sim.day - 1); };
    $('#cu-next').onclick = () => { if (sim.day < range.days.length - 1) simShow(sim.day + 1); };
    $('#cu-simday').onchange = (e) => { const k = range.days.findIndex(x => x.date === e.target.value); if (k >= 0) simShow(k); };
    $('#cu-speed').onchange = (e) => { sim.speed = +e.target.value; };
    $('#cu-all').onchange = (e) => { sim.all = e.target.checked; };
    $('#cu-slider').oninput = (e) => { sim.t = +e.target.value; draw(true); };
    $('#cu-prev').disabled = sim.day === 0; $('#cu-next').disabled = sim.day === range.days.length - 1;
    sim.chart = dayChart($('#cu-sim-chart'), sim.day, true);
    arc();
    draw(true);
    $$('#cu-range [data-day]').forEach(b => b.classList.toggle('on', +b.dataset.day === sim.day));
  }
  const mixHex = (a, b, f) => { const pa = a.match(/\w\w/g).map(h => parseInt(h, 16)), pb = b.match(/\w\w/g).map(h => parseInt(h, 16)); return '#' + pa.map((v, i) => Math.round(v + (pb[i] - v) * f).toString(16).padStart(2, '0')).join(''); };
  function shadowsSvg(alt, az) {
    if (alt <= 0.02) return '';
    const L = (hgt) => Math.min(hgt / Math.tan(alt), 80), dir = [-Math.sin(az), -Math.cos(az)];
    const sh = (p, hgt) => [p[0] + dir[0] * L(hgt), p[1] + dir[1] * L(hgt)];
    const XY = (p) => `${p[0].toFixed(2)},${(-p[1]).toFixed(2)}`;
    return sim.objects.map(o => {
      const H = o.height;
      if (o.round) {
        const c = o.round.c, r = o.round.r;
        if (o.type === 'pole') { const b = sh(c, H); return `<line x1="${XY(c).split(',')[0]}" y1="${XY(c).split(',')[1]}" x2="${XY(b).split(',')[0]}" y2="${XY(b).split(',')[1]}" stroke-width="${(r * 2).toFixed(2)}" stroke-linecap="round"/>`; }
        // canopy: a rounded band from the lowest to the highest leaves, plus the trunk
        const lo = o.type === 'conifer' ? 0.12 : 0.3, hi = o.type === 'conifer' ? 0.85 : 0.95;
        const a = sh(c, H * lo), b = sh(c, H * hi), t = sh(c, H * lo * 0.9);
        const [ax, ay] = XY(a).split(','), [bx, by] = XY(b).split(','), [cx, cy] = XY(c).split(','), [tx, ty] = XY(t).split(',');
        return `<line x1="${cx}" y1="${cy}" x2="${tx}" y2="${ty}" stroke-width="${Math.max(0.15, r * 0.12).toFixed(2)}"/><line x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" stroke-width="${(r * (o.type === 'conifer' ? 1.4 : 1.8)).toFixed(2)}" stroke-linecap="round"/><circle cx="${ax}" cy="${ay}" r="${(r * 0.95).toFixed(2)}"/>`;
      }
      const ps = o.pts, top = ps.map(p => sh(p, H));
      let out = `<polygon points="${ps.map(XY).join(' ')}"/><polygon points="${top.map(XY).join(' ')}"/>`;
      for (let i = 0; i < ps.length; i++) { const j = (i + 1) % ps.length; out += `<polygon points="${[ps[i], ps[j], top[j], top[i]].map(XY).join(' ')}"/>`; }
      return out;
    }).join('');
  }
  function draw(force) {
    if (!range || !$('#cu-sun-svg')) return;
    const nowP = performance.now();
    if (!force && nowP - sim.lastDraw < 70) return;
    sim.lastDraw = nowP;
    const t = sim.t, s = api.sunAt(t), d = range.days[sim.day], v = sim.view;
    // panels
    const LIT = 'f3b23c', SHADE = '5d6f7d', OFF = '33475a';
    let facing = 0, litSum = 0;
    $$('#cu-sun-svg .pv').forEach(el => {
      const p = s.lit[+el.dataset.ai] && s.lit[+el.dataset.ai][+el.dataset.pi];
      let col = '#' + OFF;
      if (p && p.facing) { col = mixHex(SHADE, LIT, p.lit); facing++; litSum += p.lit; }
      el.setAttribute('fill', col);
    });
    $('#cu-sun-svg .shadows').innerHTML = shadowsSvg(s.alt, s.az);
    const dusk = s.alt <= 0 ? 0.55 : Math.max(0, 0.45 - s.alt / 0.35 * 0.45);
    $('#cu-sun-svg .dusk').setAttribute('opacity', dusk.toFixed(2));
    const R = Math.min(v.w, v.h) * 0.44, ray = $('#cu-sun-svg .sunray');
    if (s.up) { const sx = v.cx + Math.sin(s.az) * R, sy = -(v.cy + Math.cos(s.az) * R); ray.style.display = ''; ray.querySelector('line').setAttribute('x2', sx.toFixed(2)); ray.querySelector('line').setAttribute('y2', sy.toFixed(2)); ray.querySelector('circle').setAttribute('cx', sx.toFixed(2)); ray.querySelector('circle').setAttribute('cy', sy.toFixed(2)); }
    else ray.style.display = 'none';
    // figures
    const kw = powerAt(t), shade = facing ? 1 - litSum / facing : null;
    const altDeg = s.alt * 180 / Math.PI, azDeg = s.az * 180 / Math.PI;
    $('#cu-stats').innerHTML = [
      ['Time', hhmm(t)], ['Sun', s.up ? `${num(altDeg)}° up, in the ${compass(azDeg)}` : 'below the horizon'],
      ['Power now', `${num(kw, kw < 10 ? 2 : 1)} kW`], ['Shade on panels', shade == null ? '—' : `${num(shade * 100)}%`],
      ['So far today', `${num(energySoFar(sim.day, t), 1)} kWh`], ['Whole day', `${num(d.kwh, 1)} kWh`]
    ].map(([l, val]) => `<div class="cu-stat"><span>${l}</span><b>${val}</b></div>`).join('');
    const sl = $('#cu-slider'); if (sl && +sl.value !== Math.round(t)) sl.value = t;
    // marker on the day chart
    const c = sim.chart, m = $('#cu-marker');
    if (c && m && c.scales && c.scales.x) { const x = c.scales.x.getPixelForValue(t); m.style.left = x + 'px'; m.style.top = c.chartArea.top + 'px'; m.style.height = (c.chartArea.bottom - c.chartArea.top) + 'px'; m.hidden = x < c.chartArea.left || x > c.chartArea.right; }
    // dot on the arc
    const dot = $('#cu-arc .now'); if (dot) { const p = arcXY(t, altDeg); dot.setAttribute('cx', p[0]); dot.setAttribute('cy', p[1]); dot.style.display = s.up ? '' : 'none'; }
  }
  const ARC = { x0: 14, w: 452, base: 78, hgt: 64 };
  const arcXY = (t, altDeg) => { const d = range.days[sim.day], h = (t - d.t0) / HR; return [(ARC.x0 + h / 24 * ARC.w).toFixed(1), (ARC.base - Math.max(0, altDeg) / 90 * ARC.hgt).toFixed(1)]; };
  function arc() {
    const d = range.days[sim.day], y = isoParts(d.date).y, south = S.site.lat >= 0;
    const path = (iso) => {
      const t0 = (iso === d.date ? d.t0 : api.localMidnight(iso)), pts = [];
      for (let k = 0; k <= 96; k++) { const t = t0 + k * 900000, alt = api.PH.solarPosition(t, S.site.lat, S.site.lon).alt * 180 / Math.PI; if (alt > 0) pts.push([(ARC.x0 + k / 4 / 24 * ARC.w).toFixed(1), (ARC.base - alt / 90 * ARC.hgt).toFixed(1)]); }
      return pts.length ? 'M' + pts.map(p => p.join(',')).join(' L') : '';
    };
    const summer = `${y}-${south ? '06' : '12'}-21`, winter = `${y}-${south ? '12' : '06'}-21`;
    $('#cu-arc').innerHTML = `<line class="hz" x1="${ARC.x0}" y1="${ARC.base}" x2="${ARC.x0 + ARC.w}" y2="${ARC.base}"/>
      <path class="ref" d="${path(summer)}"/><path class="ref" d="${path(winter)}"/><path class="day" d="${path(d.date)}"/>
      ${[0, 6, 12, 18, 24].map(h => `<text x="${ARC.x0 + h / 24 * ARC.w}" y="${ARC.base + 13}" text-anchor="${h === 0 ? 'start' : h === 24 ? 'end' : 'middle'}">${pad(h)}:00</text>`).join('')}
      <text class="ref-l" x="${ARC.x0}" y="10">Height of the sun · dashed: longest and shortest days</text><circle class="now" r="5" cx="0" cy="0"/>`;
  }
  function play() {
    if (!range) return;
    sim.playing = true; $('#cu-play').textContent = 'Pause';
    if (sim.t >= sim.sunset - 60000) sim.t = sim.sunrise;
    sim.lastFrame = performance.now();
    const step = (now) => {
      if (!sim.playing) return;
      const dt = Math.min(0.25, (now - sim.lastFrame) / 1000); sim.lastFrame = now;
      sim.t += dt * sim.speed * HR; // Normal: an hour of daylight a second
      if (sim.t >= sim.sunset) {
        if (sim.all && sim.day < range.days.length - 1) { const keepPlaying = true; simShow(sim.day + 1); sim.t = sim.sunrise; sim.playing = keepPlaying; $('#cu-play').textContent = 'Pause'; }
        else { sim.t = sim.sunset; draw(true); pause(); return; }
      }
      draw(false);
      sim.raf = requestAnimationFrame(step);
    };
    sim.raf = requestAnimationFrame(step);
  }
  function pause() { sim.playing = false; cancelAnimationFrame(sim.raf); const b = $('#cu-play'); if (b) b.textContent = 'Play'; }

  // ---------------------------------------------------------------- questions
  // ---------------------------------------------------------------- the Ask box: on the My plan page ('cu') and in the panel beside the 3D view ('ap')
  const ASK_PREFIXES = ['cu', 'ap'];
  let chips = null;
  const askMarkup = (p) => `
        <div class="cu-log" id="${p}-log" aria-live="polite"></div>
        <form class="cu-ask-form" id="${p}-ask-form"><input id="${p}-q" type="text" autocomplete="off" placeholder="e.g. What if I add a battery?" aria-label="Your question"><button class="btn primary" type="submit">Ask</button></form>
        <div class="cu-chips" id="${p}-suggest"></div>
        <p class="cu-small" id="${p}-ai-note" hidden>Questions about brands, prices and anything the built-in answers don’t cover go to an AI (Claude, by Anthropic) that searches the web. Your question and a summary of your plan are sent; not your name or address.</p>`;
  async function copyHandoff(i) {
    const x = log[i]; if (!x || !x.handoff) return;
    const text = handoffText(x.handoff);
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
      const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select();
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; } ta.remove();
    }
    lastHandoff = text;
    api.toast(ok ? 'Copied. Paste it into Claude, ChatGPT or another assistant that can search the web.' : 'Could not copy automatically. Select the question and copy it yourself.', ok ? 'ok' : 'err', 5000);
  }
  let lastHandoff = '';
  function wireAsk(p) {
    $(`#${p}-log`).addEventListener('click', (e) => { const b = e.target.closest('[data-handoff]'); if (b) copyHandoff(+b.dataset.handoff); });
    $(`#${p}-ask-form`).addEventListener('submit', (e) => { e.preventDefault(); const inp = $(`#${p}-q`), q = inp.value.trim(); if (q) { inp.value = ''; ask(q); } });
    $(`#${p}-ai-note`).hidden = !api.aiEndpoint();
    suggest(chips || A.SUGGESTED.slice(0, 6));
    renderLog();
  }
  /** The Ask panel beside the 3D view and the planner (on the My plan page, the page's own Ask card is used) */
  function toggleAsk(force) {
    const panel = $('#ask-panel'), open = force != null ? force : panel.hidden;
    const btn = $('#rail button[data-ask]');
    if (open && S.view === 'customer') { const c = $('#cu-ask'); if (c) { c.scrollIntoView({ behavior: 'smooth', block: 'start' }); setTimeout(() => { const q = $('#cu-q'); if (q) q.focus(); }, 300); } return; }
    panel.hidden = !open; if (btn) btn.setAttribute('aria-pressed', String(open));
    if (!open) return;
    if (!$('#ap-log')) { $('#ask-body').innerHTML = `<p class="ask-intro">Ask anything about your panels: what they make on any day, savings, shade, batteries and brands. Try a suggestion below.</p>${askMarkup('ap')}`; wireAsk('ap'); }
    else { $('#ap-ai-note').hidden = !api.aiEndpoint(); renderLog(); }
    setTimeout(() => { const q = $('#ap-q'); if (q) q.focus(); }, 60);
  }
  function suggest(list) {
    chips = list;
    ASK_PREFIXES.forEach(p => {
      const box = $(`#${p}-suggest`); if (!box) return;
      box.innerHTML = list.map(q => `<button type="button" class="chip">${esc(q)}</button>`).join('');
      $$(`#${p}-suggest .chip`).forEach(b => { b.onclick = () => ask(b.textContent); });
    });
  }
  const table = (t) => `<div class="cu-table-wrap"><table class="cu-table"><thead><tr>${t.head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${t.rows.map((r, i) => `<tr${i === t.mark ? ' class="pick"' : ''}>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  /** A small, safe subset of Markdown for AI answers: paragraphs, bullet and numbered lists, bold. Links become plain text (sources are listed separately). */
  function mdLite(src) {
    const inline = (t) => esc(t.replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1')).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>');
    const out = []; let list = null;
    const close = () => { if (list) { out.push(`<${list.t}>${list.items.map(i => `<li>${inline(i)}</li>`).join('')}</${list.t}>`); list = null; } };
    String(src || '').replace(/\r/g, '').split('\n').forEach(line => {
      const l = line.trim(), ul = l.match(/^[-*•]\s+(.*)$/), ol = l.match(/^\d+[.)]\s+(.*)$/);
      if (ul || ol) { const t = ul ? 'ul' : 'ol'; if (!list || list.t !== t) { close(); list = { t, items: [] }; } list.items.push((ul || ol)[1]); return; }
      close();
      if (!l) return;
      const hd = l.match(/^#{1,6}\s+(.*)$/);
      out.push(hd ? `<p><b>${inline(hd[1])}</b></p>` : `<p>${inline(l)}</p>`);
    });
    close();
    return out.join('');
  }
  const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } };
  function renderLog() {
    const html = log.map(x => {
      if (x.q != null) return `<div class="cu-msg me">${esc(x.q)}</div>`;
      if (x.pending) return `<div class="cu-msg bot${x.ai ? ' ai' : ''}"><span class="spinner"></span> ${x.ai ? 'Searching the web for you…' : 'Working it out…'}</div>`;
      if (x.ai) return `<div class="cu-msg bot ai"><span class="cu-ai-badge">AI answer${x.sources && x.sources.length ? ' · from the web' : ''}</span>${mdLite(x.text)}${x.sources && x.sources.length ? `<div class="cu-sources"><span>Sources</span><ol>${x.sources.map(s => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer nofollow">${esc(s.title || host(s.url))}</a> <small>${esc(host(s.url))}</small></li>`).join('')}</ol></div>` : ''}<p class="cu-small">AI answers can be wrong. Check prices and products with an MCS-certified installer.</p></div>`;
      if (x.error) return `<div class="cu-msg bot"><p>${esc(x.text)}</p></div>`;
      return `<div class="cu-msg bot"><p>${bold(x.text)}</p>${x.table ? table(x.table) : ''}${x.guide ? guideHtml(x.guide) : ''}${x.note ? `<p class="cu-small">${esc(x.note)}</p>` : ''}${x.handoff ? `<button class="link cu-handoff" type="button" data-handoff="${log.indexOf(x)}">Copy this question with your plan’s figures for your own AI assistant</button>` : ''}</div>`;
    }).join('');
    ASK_PREFIXES.forEach(p => { const el = $(`#${p}-log`); if (el) { el.innerHTML = html; el.scrollTop = el.scrollHeight; } });
  }
  const TYPE_LABEL = { hybrid: 'battery with hybrid inverter', integrated: 'battery with built-in inverter', 'ac-coupled': 'add-on battery (own inverter)' };
  const guideHtml = (g) => `<ul class="cu-guide">${g.items.map(b => `<li><a href="${esc(b.url)}" target="_blank" rel="noopener noreferrer nofollow"><b>${esc(b.brand)}</b></a> ${esc(b.products)}<br><span>${esc(TYPE_LABEL[b.type] || b.type)} · ${esc(b.sizes)}${b.inverter ? ' · ' + esc(b.inverter) : ''} · warranty ${esc(b.warranty)}${b.caveat ? ` · <i>${esc(b.caveat)}</i>` : ''}</span></li>`).join('')}</ul>`;
  /** A self-contained question for the customer's own AI assistant: the plan's figures, no name or address */
  function handoffText(q) {
    const y = year(), d = planFacts(), a = metrics.a, st = storage(), b = battery();
    const lines = [
      `I am planning solar panels for my home in the UK. Figures from ARIEN's digital twin of my home:`,
      `- ${d.panels} panels, ${num(d.kwp, 2)} kW${d.facing ? `, facing ${d.facing}` : ''}${d.tilt != null ? `, tilted ${d.tilt}°` : ''}`,
      `- about ${num(y.kwh)} kWh a year; I would use ${num(y.selfShare * 100)}% of it at home${b ? ` (with a ${b.capacity} kWh battery)` : ''}`,
      `- electricity ${num(a.importPrice, 1)}p per kWh to buy, ${num(a.exportPrice, 1)}p to sell; home use ${num(a.annualUse)} kWh a year`,
      st && st.battery.best ? `- suggested battery about ${st.battery.best.capacity} kWh; inverter about ${st.inverter.best ? st.inverter.best.size : '?'} kW` : '',
      '', `My question: ${q}`, '', 'Please search for current information, cite your sources, and keep it to plain English.'];
    return lines.filter((l, i) => l || i > 4).join('\n');
  }
  /** What goes to the AI with a question: the site's figures, no name or address, position rounded to about 10 km */
  function aiContext() {
    const y = year(), d = planFacts(), a = metrics.a, st = storage();
    const r1 = (v, n = 0) => v == null || !isFinite(v) ? null : Math.round(v * 10 ** n) / 10 ** n;
    return {
      place: { lat: r1(S.site.lat, 1), lon: r1(S.site.lon, 1) }, currency: 'GBP',
      plan: { panels: d.panels, kwp: r1(d.kwp, 2), facing: d.facing, tilt: d.tilt, mount: d.mount, groups: d.groups.map(g => ({ panels: g.panels, kwp: r1(g.kwp, 2), azimuth: r1(g.azimuth), tilt: r1(g.tilt), panel: g.model || null })) },
      year: { kwh: r1(y.kwh), savings_gbp: r1(y.savings), self_use_share: r1(y.selfShare, 2), payback_years: r1(y.payback, 1), installed_cost_gbp: r1(y.capex), shading_loss: r1(y.shadingPct, 3) },
      prices: { import_p_per_kwh: a.importPrice, export_p_per_kwh: a.exportPrice, home_use_kwh_a_year: a.annualUse },
      battery_sizing: st ? { recommended_kwh: st.battery.best ? st.battery.best.capacity : null, no_battery_self_use: r1(st.battery.base.selfShare, 2),
        options: st.battery.rows.map(r => ({ kwh: r.capacity, self_use: r1(r.selfShare, 2), extra_gbp_a_year: r1(r.extraValue), break_even_price_gbp_over_10y: r1(r.breakEven) })) } : null,
      inverter_sizing: st && st.inverter.best ? { recommended_kw: st.inverter.best.size, within_g98: st.inverter.best.g98, note: 'G98 allows 3.68 kW per phase to be fitted then notified; above that a G99 application comes first' } : null,
      dates_on_screen: range ? { from: range.start, to: range.end, kwh: r1(range.kwh, 1) } : null
    };
  }
  async function aiAsk(q, entry, twinAnswer) {
    const url = api.aiEndpoint();
    const history = [];
    const upto = log.lastIndexOf(log.slice().reverse().find(x => x.q != null)); // the question being asked now
    for (let i = 0; i < upto; i++) if (log[i].q != null && log[i + 1] && !log[i + 1].pending && log[i + 1].text) history.push({ q: log[i].q, a: log[i + 1].text });
    Object.assign(entry, { pending: true, ai: true }); renderLog();
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 90000);
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: q, history: history.slice(-3), context: { ...aiContext(), twin_answer: twinAnswer || null } }), signal: ctl.signal });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.answer) throw new Error(j.error || `the service answered ${r.status}`);
      Object.assign(entry, { pending: false, ai: true, text: j.answer, sources: (j.sources || []).filter(s => s && /^https?:\/\//.test(s.url)).slice(0, 8) });
    } catch (e) {
      Object.assign(entry, { pending: false, ai: false, error: true, text: e.name === 'AbortError' ? 'The AI answer took too long. Please try again in a minute.' : `I could not get an AI answer just now: ${e.message || e}.${/try again/i.test(String(e.message)) ? '' : ' Please try again in a minute.'}` });
    } finally { clearTimeout(timer); }
    renderLog();
  }
  function askCtx() {
    const d = planFacts(), a = metrics ? metrics.a : api.finAssume(), n = api.sourceNote();
    return {
      now: Date.now(), offset: api.offsetAt(Date.now()), annualUse: a.annualUse, carbon: a.carbonFactor,
      prices: { importPrice: a.importPrice, exportPrice: a.exportPrice },
      plan: d, year: year(), range: range ? { ...range, label: range.label } : null, storage: storage(), products: root.ArienProducts || null,
      money: (r) => rangeValue(r),
      getRange: async (s, e) => { const r = await api.simulateRange(s, e); return { ...r, label: rangeLabel(s, e) }; },
      peakOf: (day) => day && day.peakAt && day.peakKw > 0.01 ? { at: hhmm(day.peakAt), kw: day.peakKw } : null,
      bestWindow: (r) => bestWindow(r),
      how: { summary: 'The weather comes from Open-Meteo: the forecast for the coming week, and recorded weather for past dates.', detail: `For the technically minded: the ${n.model} model turns weather into sunlight on your panels, and ${num(n.cells)} small patches of panel are each checked for shade. The developer view (Alt+M) has all the settings.` }
    };
  }
  /** The 3 hours with the most solar power on the best (or first) day of a range */
  function bestWindow(r) {
    if (!r || !r.days || !r.days.length) return null;
    const t = today(), days = r.days.filter(d => d.date >= t);
    const d = (days.length ? days : r.days).slice(0, 3).sort((x, y) => y.kwh - x.kwh)[0];
    if (!d || d.kwh < 0.05) return null;
    const k0 = Math.round((d.t0 - r.hours.t0) / HR), k1 = Math.round((d.t1 - r.hours.t0) / HR);
    let best = null; for (let k = k0; k + 3 <= k1; k++) { const s = r.hours.kw[k] + r.hours.kw[k + 1] + r.hours.kw[k + 2]; if (!best || s > best.s) best = { s, k }; }
    const a = r.hours.t0 + best.k * HR;
    return { from: hhmm(a), to: hhmm(a + 3 * HR), dayLabel: d.date === t ? 'today' : dayLong(d.date), kw: d.peakKw };
  }
  /** The year's figures, worked out if this is the first question (e.g. asked from the 3D view) */
  async function ensureMetrics() {
    if (metrics && resultKey() === lastKey) return true;
    if (!S.arrays.length) return false;
    try { if (!(await api.ensureResults())) return false; } catch (e) { return false; }
    metrics = root.ArienDashboard && root.ArienDashboard.metrics(); lastKey = resultKey();
    return !!metrics;
  }
  let pendingPlay = false;
  /** Change the plan from a typed request (like the Design kit) and say what changed */
  function applyAction(act) {
    const before = year(), fin = S.finance || (S.finance = {}), pct = (v) => num(v * 100) + '%', kwhs = (c) => num(c, c % 1 ? 1 : 0);
    let lead;
    if (act.type === 'battery-remove') {
      if (!fin.battery) return { text: 'Your plan has no battery to take out.' };
      delete fin.battery; lead = 'Took the battery out of your plan.';
    } else if (act.type === 'battery-cost') {
      if (!fin.battery) return { text: `There is no battery in your plan yet. Say “add a battery costing ${gbp(act.cost)}” to add one.`, chips: [`Add a battery costing ${gbp(act.cost)}`] };
      fin.battery = { ...fin.battery, cost: act.cost }; lead = `Noted: the battery costs ${gbp(act.cost)} installed.`;
    } else {
      const st = storage(), cap = act.capacity || (st && st.battery.best ? st.battery.best.capacity : 5);
      fin.battery = { capacity: cap, power: Math.min(5, Math.max(2.5, cap / 2)), efficiency: 0.9, cost: act.cost != null ? act.cost : (fin.battery && fin.battery.cost) || null };
      lead = `Added a **${kwhs(cap)} kWh battery** to your plan${act.capacity ? '' : ' (the size that suits it best)'}.`;
    }
    api.saveSoon();
    metrics = root.ArienDashboard.metrics(); lastKey = resultKey();
    const y = year(), b = fin.battery;
    let text = `${lead} You would use **${pct(y.selfShare)}** of your solar power at home (was ${pct(before.selfShare)}) and save about **${gbp(y.savings)} a year** (was ${gbp(before.savings)}).`;
    let note = '';
    if (b && b.cost > 0) text += y.payback ? ` With the battery’s ${gbp(b.cost)} included, the whole system pays for itself in about **${num(y.payback, 1)} years**.` : ` With the battery’s ${gbp(b.cost)} included, the system does not pay for itself within ${num(y.lifetime)} years.`;
    else if (b) note = 'The payback does not include the battery’s price yet. Tell me what you were quoted, for example “the battery costs £3,500”.';
    if (S.view === 'customer' && $('#cu-hero')) { hero(); plan(); if (range) results(); }
    return { text, note, chips: b ? (b.cost > 0 ? ['Remove the battery', 'Which battery and inverter brands would suit me?'] : ['The battery costs £3,500', 'Remove the battery']) : ['Add a battery', 'What if I add a battery?'] };
  }
  async function ask(q) {
    log.push({ q }); const pending = { pending: true }; log.push(pending); renderLog();
    if (!(await ensureMetrics())) {
      Object.assign(pending, { pending: false, text: S.arrays.length ? 'I could not get your results just now. Please try again in a minute.' : 'There is no solar plan here yet. Open Design to place some panels, then ask again.' });
      renderLog(); return;
    }
    let r;
    try { r = await A.answer(q, askCtx()); } catch (e) { r = { text: 'Something went wrong working that out: ' + (e.message || e) }; }
    if (r.action) { const out = applyAction(r.action); Object.assign(pending, { pending: false, text: out.text, note: out.note || '' }); renderLog(); suggest(out.chips || A.SUGGESTED.slice(0, 6)); return; }
    const aiOn = !!api.aiEndpoint();
    if (r.ai === 'general' && aiOn) { if (r.chips) suggest(A.SUGGESTED.slice(0, 6)); await aiAsk(q, pending); return; }
    let note = r.note || '';
    if (r.ai === 'products' && !aiOn && !r.guide) note = [note, 'Live brand and price suggestions are not switched on for this site yet. An MCS-certified installer can recommend makes that fit these sizes.'].filter(Boolean).join(' ');
    Object.assign(pending, { pending: false, text: r.text, note, table: r.table || null, guide: r.guide || null, handoff: r.ai && !aiOn ? q : null });
    renderLog();
    if (r.chips) suggest(r.chips);
    if (r.ai === 'products' && aiOn) { const more = {}; log.push(more); await aiAsk(q, more, r.text.replace(/\*\*/g, '')); }
    const onPage = S.view === 'customer' && $('#cu-from');
    if (r.range && !(sel && r.range.start === sel.start && r.range.end === sel.end)) {
      if (onPage) { try { await setRange(r.range.start, r.range.end); } catch (e) { /* shown in the dates card */ } }
      else sel = { start: r.range.start, end: r.range.end }; // My plan opens on these dates
    }
    if (r.show) {
      if (onPage && range) { $('#cu-sun').scrollIntoView({ behavior: 'smooth', block: 'start' }); play(); }
      else { pendingPlay = true; api.setView('customer'); }
    }
  }

  function how() {
    const n = api.sourceNote(), a = metrics.a;
    const src = [...api.weatherSources(), ...(range ? range.sources : [])];
    $('#cu-how-body').innerHTML = `<ul>
      <li><b>Weather.</b> The forecast for the next 7 days and recorded weather for past dates come from Open-Meteo. Dates further ahead use the weather of the same dates in the last 12 months, which is a guide to a typical year rather than a forecast.</li>
      <li><b>Sunlight on your panels.</b> For every hour the sun’s position is worked out for your exact location, then the weather turns that into the sunlight reaching each panel at its angle (model: ${esc(n.model)}).</li>
      <li><b>Shade.</b> ${num(n.cells)} small patches of panel are each checked for anything between them and the sun: ${n.objects ? `the ${num(n.objects)} object${n.objects === 1 ? '' : 's'} you added` : 'nothing has been added around the panels yet'}${n.tiles ? ', the surrounding 3D buildings and trees' : ''}, and your other panels.</li>
      <li><b>Losses.</b> Hot panels make a little less power, and ${num(a.systemLosses)}% is taken off for the inverter, wiring and dirt.</li>
      <li><b>Money.</b> Your solar power is matched hour by hour against a typical home using ${num(a.annualUse)} kWh a year. Power you use saves ${num(a.importPrice, 1)}p per kWh; the rest is sold at ${num(a.exportPrice, 1)}p.</li>
    </ul><p class="cu-small">Sources: ${src.map(esc).join('; ')}.</p>
    <p class="cu-small">Want the models and settings? <button class="link" type="button" id="cu-how-dev">Open the developer view</button> (Alt+M).</p>`;
    $('#cu-how-dev').onclick = () => api.goDev();
  }
  function toast(m) { api.toast(m, 'info', 4500); }

  function empty() {
    $('#cu-body').innerHTML = `<section class="cu-card cu-empty"><h2>No solar plan here yet</h2><p>Start by placing panels on your roof. It takes a minute: describe what you want or draw the roof on the map.</p><button class="btn primary" type="button" id="cu-start">Design my system</button></section>`;
    $('#cu-start').onclick = () => api.goDesign();
  }
  function loading(step) {
    const msg = step === 'forecast' ? 'Getting this week’s weather forecast for your site…' : step === 'yield' ? 'Working out a year of sunshine on your panels…' : 'Getting your solar plan ready…';
    const el = $('#cu-loading'); if (el) el.textContent = msg;
    else $('#cu-body').innerHTML = `<section class="cu-card cu-empty"><span class="spinner big"></span><p id="cu-loading">${msg}</p><p class="cu-small">This takes a few seconds the first time.</p></section>`;
  }

  async function show() {
    const my = ++token; pause();
    header();
    if (!S.arrays.length) { metrics = null; range = null; empty(); return; }
    busy = true; loading();
    let ok = false, err = null;
    try { ok = await api.ensureResults((st) => { if (my === token) loading(st); }); } catch (e) { err = e; }
    busy = false;
    if (my !== token) return;
    metrics = root.ArienDashboard && root.ArienDashboard.metrics();
    if (!ok || !metrics) {
      $('#cu-body').innerHTML = `<section class="cu-card cu-empty"><h2>Could not get your results</h2><p>${esc(err ? err.message || err : 'The weather service did not answer.')} Please try again in a minute.</p><button class="btn primary" type="button" id="cu-again">Try again</button></section>`;
      $('#cu-again').onclick = () => show(); return;
    }
    lastKey = resultKey();
    shell(); hero(); plan(); how(); renderLog();
    const r = sel || (() => { const p = preset('next7'); return { start: p[0], end: p[1] }; })();
    try { await setRange(r.start, r.end, { day: range && range.days[sim.day] ? range.days[sim.day].date : null }); how(); } catch (e) { /* shown in the card */ }
    if (pendingPlay && range && my === token) { pendingPlay = false; $('#cu-sun').scrollIntoView({ behavior: 'smooth', block: 'start' }); play(); }
    $('#cu-foot-text').textContent = 'Estimates from ARIEN’s digital twin of your site. Weather data: Open-Meteo.com (CC BY 4.0).';
  }
  const resultKey = () => [S.yieldRes && S.yieldRes.at, S.yieldRes && S.yieldRes.stale, S.forecastRes && S.forecastRes.at, S.forecastRes && S.forecastRes.stale, S.arrays.length, api.designGen()].join('|');

  root.ArienCustomer = {
    init(a) {
      api = a; S = a.state; F = root.ArienFinance; A = root.ArienAsk; Ch = root.ArienCharts;
      $('#cu-edit').onclick = () => api.goDesign();
      $('#cu-3d').onclick = () => api.go3D();
      $('#cu-dev').onclick = () => api.goDev();
      $('#cu-site-pick').onchange = (e) => { const id = e.target.value; if (id) api.openSite(id, 'customer', header); };
      window.addEventListener('resize', () => { if (S.view === 'customer') draw(true); });
      $('#ask-close').onclick = () => toggleAsk(false);
    },
    toggleAsk: (force) => toggleAsk(force),
    /** The app changed view: on the My plan page its own Ask card replaces the panel */
    viewChanged(v) { if (v === 'customer' && !$('#ask-panel').hidden) toggleAsk(false); if (v !== 'customer') pause(); },
    show() { return show(); },
    /** Results changed while the view is open (design edited elsewhere, a new forecast): redraw */
    refresh() { if (!S || S.view !== 'customer' || busy) return; if (resultKey() !== lastKey) show(); },
    // for tests
    _state: () => ({ range, sel, sim: { day: sim.day, t: sim.t, playing: sim.playing }, metrics: !!metrics, log: log.slice() }),
    _ask: (q) => ask(q), _handoff: () => lastHandoff, _setRange: (a, b) => setRange(a, b), _simShow: (i) => simShow(i), _year: () => year()
  };
})(typeof window !== 'undefined' ? window : globalThis);
