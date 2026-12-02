/* ARIEN Ask — plain-language questions about a customer's own solar plan, answered from the twin's results.
 * Rules-based: it reads dates and topics from the question and fills in sentences from numbers the twin already
 * computed. No AI service is called, nothing leaves the browser. Pure functions (no DOM).
 * Browser: window.ArienAsk. Node: module.exports. */
(function (root) {
  'use strict';
  const DAY = 86400000;
  const MON = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const MON_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const WDAY = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const WDAY_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MAX_DAYS = 366;
  const pad = (n) => String(n).padStart(2, '0');
  const nf = (v, d = 0) => v == null || !isFinite(v) ? '—' : Number(v).toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d });
  const gbp = (v) => '£' + nf(Math.abs(v), Math.abs(v) < 10 ? 2 : 0);

  // ---------------------------------------------------------------- dates (a "date" here is local midnight kept as UTC ms)
  const todayOf = (now, off) => { const d = new Date(now + off); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
  const isoOf = (D) => new Date(D).toISOString().slice(0, 10);
  const fromIso = (s) => Date.parse(s + 'T00:00:00Z');
  const ymd = (D) => { const d = new Date(D); return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), wd: d.getUTCDay() }; };
  const mk = (y, m, d) => Date.UTC(y, m, d);
  const monthEnd = (y, m) => mk(y, m + 1, 0);
  const validDay = (y, m, d) => { const t = new Date(Date.UTC(y, m, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m && t.getUTCDate() === d; };

  /** "Tue 25 Nov", "25–29 Nov", "25 Nov – 3 Dec", with the year when it is not the current one */
  function labelRange(a, b, today, long = false) {
    const A = ymd(a), B = ymd(b), cy = ymd(today).y;
    const yr = (X) => X.y !== cy ? ' ' + X.y : '';
    const dn = (X) => (long ? WDAY_LONG[X.wd] : WDAY_LONG[X.wd].slice(0, 3)) + ' ' + X.d + ' ' + (long ? MON[X.m][0].toUpperCase() + MON[X.m].slice(1) : MON_SHORT[X.m]);
    if (a === b) return dn(A) + yr(A);
    if (A.y === B.y && A.m === B.m) return `${A.d}–${B.d} ${MON_SHORT[A.m]}${yr(A)}`;
    if (A.y === B.y) return `${A.d} ${MON_SHORT[A.m]} – ${B.d} ${MON_SHORT[B.m]}${yr(A)}`;
    return `${A.d} ${MON_SHORT[A.m]} ${A.y} – ${B.d} ${MON_SHORT[B.m]} ${B.y}`;
  }
  const mondayOf = (D) => D - ((ymd(D).wd + 6) % 7) * DAY;

  /** The instance (previous, this or next year) of a calendar span whose centre is nearest today */
  function nearest(today, make) {
    const y = ymd(today).y; let best = null;
    for (const yy of [y - 1, y, y + 1]) { const [a, b] = make(yy); const c = (a + b) / 2, dist = Math.abs(c - today); if (!best || dist < best.dist) best = { a, b, dist }; }
    return best;
  }
  const SEASONS = { spring: [2, 4], summer: [5, 7], autumn: [8, 10], fall: [8, 10], winter: [11, 1] };
  const seasonSpan = (name, year) => { const [m0, m1] = SEASONS[name]; return m0 > m1 ? [mk(year, m0, 1), monthEnd(year + 1, m1)] : [mk(year, m0, 1), monthEnd(year, m1)]; };
  const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
  const monthIndex = (s) => MON.findIndex(m => m.startsWith(s.slice(0, 3)));

  /**
   * Find the dates a question is about. Returns { start, end (YYYY-MM-DD), label, clamped } or null.
   * `now` is a time in ms, `off` the site's UTC offset in ms (so "today" is the site's today).
   */
  function parseWhen(text, now, off = 0) {
    let t = ' ' + String(text || '').toLowerCase().replace(/[,;]/g, ' ').replace(/\s+/g, ' ') + ' ';
    // "may" is also a verb: keep it as a month only where a month is likely
    t = t.replace(/\bmay\b/g, (m, at, s) => /(\bin|\bduring|\bfor|\bof|\blast|\bnext|\bthis|\bearly|\blate|\bmid|\d(?:st|nd|rd|th)?)\s*$/.test(s.slice(0, at)) || /^\s*\d/.test(s.slice(at + 3)) ? 'may' : 'mayx');
    const today = todayOf(now, off), Y = ymd(today).y;
    const out = (a, b) => {
      if (b < a) [a, b] = [b, a];
      let clamped = false; if ((b - a) / DAY + 1 > MAX_DAYS) { b = a + (MAX_DAYS - 1) * DAY; clamped = true; }
      return { start: isoOf(a), end: isoOf(b), label: labelRange(a, b, today), clamped };
    };
    const yearOf = (s, m, d) => { if (s) { const y = Number(s); return y < 100 ? 2000 + y : y; } // no year: the nearest such date to today
      let best = null; for (const yy of [Y - 1, Y, Y + 1]) { if (!validDay(yy, m, d)) continue; const dist = Math.abs(mk(yy, m, d) - today); if (!best || dist < best.dist) best = { yy, dist }; } return best ? best.yy : Y; };
    let m;
    // two ISO dates, or one
    const isos = [...t.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)].filter(x => validDay(+x[1], +x[2] - 1, +x[3]));
    if (isos.length >= 2) return out(mk(+isos[0][1], isos[0][2] - 1, +isos[0][3]), mk(+isos[1][1], isos[1][2] - 1, +isos[1][3]));
    if (isos.length === 1) return out(mk(+isos[0][1], isos[0][2] - 1, +isos[0][3]), mk(+isos[0][1], isos[0][2] - 1, +isos[0][3]));
    // 5/7/2026 or 05.07.26: day first
    const slash = [...t.matchAll(/\b(\d{1,2})[\/.](\d{1,2})[\/.](\d{2,4})\b/g)].filter(x => validDay(+x[3] < 100 ? 2000 + +x[3] : +x[3], +x[2] - 1, +x[1]));
    if (slash.length) { const f = (x) => mk(+x[3] < 100 ? 2000 + +x[3] : +x[3], +x[2] - 1, +x[1]); return slash.length > 1 ? out(f(slash[0]), f(slash[1])) : out(f(slash[0]), f(slash[0])); }
    // 5-12 July (2026), 5 to 12 July
    m = t.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:-|–|to|until|till|through)\\s*(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?${MONTH_RE}\\b(?:\\s+(\\d{4}))?`));
    if (m) { const mo = monthIndex(m[3]), y = yearOf(m[4], mo, +m[1]); if (validDay(y, mo, +m[1]) && validDay(y, mo, +m[2])) return out(mk(y, mo, +m[1]), mk(y, mo, +m[2])); }
    // 5 July (2026), 5th of July, July 5(th)
    m = t.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?${MONTH_RE}\\b(?:\\s+(\\d{4}))?`));
    let day = null;
    if (m && validDay(yearOf(m[3], monthIndex(m[2]), +m[1]), monthIndex(m[2]), +m[1])) day = { mo: monthIndex(m[2]), d: +m[1], y: m[3] };
    if (!day) { m = t.match(new RegExp(`\\b${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:\\s+(\\d{4}))?`)); if (m && +m[2] <= 31 && validDay(yearOf(m[3], monthIndex(m[1]), +m[2]), monthIndex(m[1]), +m[2])) day = { mo: monthIndex(m[1]), d: +m[2], y: m[3] }; }
    if (day) { const y = yearOf(day.y, day.mo, day.d); return out(mk(y, day.mo, day.d), mk(y, day.mo, day.d)); }
    // relative spans
    if ((m = t.match(/\b(next|coming|following)\s+(\d{1,3})\s+days?\b/))) return out(today, today + (Math.max(1, +m[2]) - 1) * DAY);
    if ((m = t.match(/\b(last|past|previous)\s+(\d{1,3})\s+days?\b/))) return out(today - Math.max(1, +m[2]) * DAY, today - DAY);
    if (/\b(last|past|previous)\s+(12|twelve)\s+months\b|\b(last|past)\s+year\b(?!\s*s)/.test(t) && !/\blast year\b/.test(t)) return out(today - 364 * DAY, today);
    if (/\blast\s+week\b/.test(t)) { const a = mondayOf(today) - 7 * DAY; return out(a, a + 6 * DAY); }
    if (/\bnext\s+week\b/.test(t)) { const a = mondayOf(today) + 7 * DAY; return out(a, a + 6 * DAY); }
    if (/\bthis\s+week\b/.test(t)) { const a = mondayOf(today); return out(a, a + 6 * DAY); }
    if (/\b(this|the|next|coming)\s+weekend\b/.test(t) || /\bweekend\b/.test(t)) { const sat = mondayOf(today) + 5 * DAY + (/\bnext\b/.test(t) ? 7 * DAY : 0); const start = ymd(today).wd === 0 && !/\bnext\b/.test(t) ? today - DAY : sat; return out(start, start + DAY); }
    if (/\blast\s+month\b/.test(t)) { const { y, m: mo } = ymd(today); return out(mk(y, mo - 1, 1), monthEnd(y, mo - 1)); }
    if (/\bnext\s+month\b/.test(t)) { const { y, m: mo } = ymd(today); return out(mk(y, mo + 1, 1), monthEnd(y, mo + 1)); }
    if (/\bthis\s+month\b/.test(t)) { const { y, m: mo } = ymd(today); return out(mk(y, mo, 1), monthEnd(y, mo)); }
    if (/\blast\s+year\b/.test(t)) return out(mk(Y - 1, 0, 1), mk(Y - 1, 11, 31));
    if (/\bnext\s+year\b/.test(t)) return out(mk(Y + 1, 0, 1), mk(Y + 1, 11, 31));
    if (/\bthis\s+year\b/.test(t)) return out(mk(Y, 0, 1), mk(Y, 11, 31));
    // single days
    if (/\bday after tomorrow\b/.test(t)) return out(today + 2 * DAY, today + 2 * DAY);
    if (/\btomorrow\b/.test(t)) return out(today + DAY, today + DAY);
    if (/\byesterday\b/.test(t)) return out(today - DAY, today - DAY);
    if (/\b(today|tonight|this afternoon|this morning|right now)\b/.test(t)) return out(today, today);
    m = t.match(new RegExp(`\\b(last|next|this|on)?\\s*(${WDAY.join('|')})\\b`));
    if (m) { const w = WDAY.indexOf(m[2]), cur = ymd(today).wd; let diff = (w - cur + 7) % 7; if (m[1] === 'last') diff = diff === 0 ? -7 : diff - 7; else if (m[1] === 'next' && diff === 0) diff = 7; return out(today + diff * DAY, today + diff * DAY); }
    // a whole month or season, with an optional year
    m = t.match(new RegExp(`\\b(last|next|this|in|during|for|of|every|early|late|mid)?\\s*${MONTH_RE}\\b(?:\\s+(\\d{4}))?`));
    if (m) {
      const mo = monthIndex(m[2]);
      if (m[3]) return out(mk(+m[3], mo, 1), monthEnd(+m[3], mo));
      const span = (yy) => [mk(yy, mo, 1), monthEnd(yy, mo)];
      if (m[1] === 'last') { const y = mo <= ymd(today).m ? Y : Y - 1; return out(...span(y)); }
      if (m[1] === 'next') { const y = mo > ymd(today).m ? Y : Y + 1; return out(...span(y)); }
      const n = nearest(today, span); return out(n.a, n.b);
    }
    m = t.match(/\b(last|next|this|in|during|every)?\s*(spring|summer|autumn|fall|winter)\b/);
    if (m) {
      const n = nearest(today, (yy) => seasonSpan(m[2], yy));
      if (m[1] === 'last') { const past = [Y - 1, Y].map(yy => seasonSpan(m[2], yy)).filter(s => s[1] < today); const s = past[past.length - 1] || seasonSpan(m[2], Y - 1); return out(s[0], s[1]); }
      if (m[1] === 'next') { const fut = [Y, Y + 1].map(yy => seasonSpan(m[2], yy)).filter(s => s[0] > today); return out(fut[0][0], fut[0][1]); }
      return out(n.a, n.b);
    }
    return null;
  }

  // ---------------------------------------------------------------- what the question is about
  const INTENTS = [
    ['howworks', /\b(how (does|do|is) (this|it|that|the \w+) work|how (do|does|is|are|did).*(calculat|work out|forecast|estimat|know|predict|simulat)|accura|reliab|trust|assum|what (model|method|data|weather)|where.*(data|weather)|explain)/],
    ['appliance', /\b(dishwasher|washing|dryer|tumble|oven|kettle|appliance|immersion|(run|use) my\b|charge (my|the) (car|ev)|car charg|\bev\b|when (should|can|do) i (use|run|put|switch|charge)|best time to (use|run|charge))/],
    ['bestday', /\b(best|worst|sunniest|cloudiest|dullest|brightest|peak|highest|lowest|most|least)\s+(day|month|week|time|hour)|\b(which|what)\s+(day|month)\b/],
    ['sun', /\b(show|see|watch|simulat\w*|animat\w*|play)\b.*\b(sun|shadow|shadows|shade|shading)\b|\bsun\s?(path|rise|set|simulation)|\bwhere (is|will) the sun/],
    ['shade', /\b(shad(e|ed|ing|ow|ows)|tree|trees|blocked|block(s|ing)?|obstruct|chimney|neighbo)/],
    ['brands', /\b(brands?|manufacturers?|which make|products?|suppliers?|installers?|which (battery|batteries|inverters?|panels?|system|one)\b.*\b(buy|get|choose|pick|go for|best)|best (battery|batteries|inverters?|solar panels?)|(recommend|suggest)\w*\b.*\b(brands?|products?|systems?|batter(y|ies)|inverters?|suppliers?)|tesla|powerwall|givenergy|solaredge|enphase|huawei|sunsynk|fox ?ess|growatt|sigenergy|solis|alpha ?ess|myenergi)/],
    ['battery', /\b(batter(y|ies)|storage|store|inverters?|hybrid)\b/],
    ['payback', /\b(pay\s?back|pays? for itself|break\s?even|worth it|worthwhile|return on|roi|recoup|cost|costs|price|invest|afford|quote|how long.*(pay|take))/],
    ['co2', /\b(co2|co₂|carbon|emission|environment|green|climate|planet)/],
    ['selfuse', /\b(self.?use|self.?consum|use (it )?myself|used at home|use at home|sell (it )?back|export(ed|s)?|to the grid|into the grid)/],
    ['savings', /\b(sav(e|es|ing|ings)|bill|bills|money|earn|income|£|pounds?|cash|cheaper|worth|value|profit)/],
    ['weather', /\b(cloud|clouds|cloudy|rain|rainy|overcast|snow|storm|dull|grey|gray|fog|night|dark|dusk|dawn)/],
    ['plan', /\b(how many panels|number of panels|how (big|large) is|kwp|kilowatt|system size|tilt|angle|orient|facing|roof|direction|array|inverter|my (plan|system|design|setup))/],
    ['energy', /\b(how much|generat|produc|output|energy|kwh|power|make|makes|yield|sun|sunny|sunshine|solar|electricity|will i get|would i get)/]
  ];
  function intent(text) {
    const t = String(text || '').toLowerCase();
    for (const [k, re] of INTENTS) if (re.test(t)) return k;
    return null;
  }

  // ---------------------------------------------------------------- answers
  const dayLabel = (iso, today) => labelRange(fromIso(iso), fromIso(iso), today);
  const KIND_NOTE = {
    typical: 'That date is too far ahead to forecast, so this uses typical weather for the time of year (the same dates in the last 12 months). It is a guide, not a forecast.',
    forecast: 'Weather from the 7-day forecast.',
    recorded: 'Based on the weather that was actually recorded.',
    mixed: 'Part of this period is recorded weather and part is forecast or typical weather.'
  };
  function kindOf(range) {
    const ks = new Set((range.days || []).map(d => d.kind));
    if (ks.size === 1) return [...ks][0];
    return ks.size ? 'mixed' : 'recorded';
  }
  const verb = (range, today) => {
    const end = fromIso(range.end), start = fromIso(range.start);
    return end < today ? 'would have made' : start > today || kindOf(range) === 'forecast' ? 'should make' : 'would make';
  };
  const hhmm = (t, off) => { const d = new Date(t + off); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };

  // ---------------------------------------------------------------- batteries and inverters (figures from finance.batteryOptions / inverterOptions)
  const pctf = (v) => nf(v * 100) + '%';
  const kwhf = (c) => nf(c, c % 1 ? 1 : 0);
  function storageText(st, ctx, wantsBatt, wantsInv) {
    const B = st.battery, I = st.inverter, out = [];
    if (wantsBatt) {
      if (B.best) {
        const i = B.rows.indexOf(B.best), next = B.rows[i + 1];
        out.push(`For your plan a **${kwhf(B.best.capacity)} kWh battery** is the sensible size: you would use about **${pctf(B.best.selfShare)}** of your solar power at home instead of ${pctf(B.base.selfShare)}, worth about **${gbp(B.best.extraValue)} a year** more.`);
        if (next) out.push(`Bigger batteries add less each step: ${kwhf(next.capacity)} kWh would be worth ${gbp(next.extraValue)} a year.`);
        out.push(`It pays for itself over ${nf(B.life)} years if it costs less than about **${gbp(B.best.breakEven)}** installed.`);
      } else out.push('A battery would add little here: your home already uses nearly all of your solar power as it is made.');
    }
    if (wantsInv && I.best) {
      const sz = nf(I.best.size, I.best.size % 1 ? 2 : 0);
      out.push(`For the inverter, about **${sz} kW** suits your ${nf(I.kwp, 1)} kW of panels: it loses under 1% of the year’s power when the panels make more than it can pass on.`);
      out.push(I.best.g98 ? `That is within the ${nf(I.g98Limit, 2)} kW per phase that can be fitted first and reported to the network operator afterwards (G98).` : `That is above ${nf(I.g98Limit, 2)} kW per phase, so on a single-phase supply your installer applies to the network operator before connecting (G99). They can advise whether a smaller inverter is worth it to avoid that.`);
      if (wantsBatt && B.best) out.push('A hybrid inverter runs the panels and the battery together, so one box does both.');
    }
    return out;
  }
  const batteryTable = (B) => ({ head: ['Battery', 'Solar used at home', 'Extra a year', 'Pays back if under'], rows: [['None', pctf(B.base.selfShare), '—', '—']].concat(B.rows.map(r => [kwhf(r.capacity) + ' kWh', pctf(r.selfShare), gbp(r.extraValue), gbp(r.breakEven)])), mark: B.best ? B.rows.indexOf(B.best) + 1 : -1 });
  const storageNote = (ctx, wantsBatt, wantsInv) => [wantsBatt ? `Battery figures come from your year of hourly results and a typical home’s use: power you would have sold at ${nf(ctx.prices.exportPrice, 1)}p is used instead of buying at ${nf(ctx.prices.importPrice, 1)}p. Prices are held flat; battery prices are not included.` : '', wantsInv ? 'Inverter figures use hourly averages, which hide brief peaks.' : ''].filter(Boolean).join(' ');

  /**
   * Requests that change the plan, like the Design kit's typed requests: add or remove a battery, give its price.
   * Returns { type: 'battery-add' | 'battery-remove' | 'battery-cost', capacity?, cost? } or null. "What if…" and
   * "should I…" stay questions (answered with sizes), not changes.
   */
  function parseAction(text) {
    const t = ' ' + String(text || '').toLowerCase().replace(/[’']/g, "'") + ' ';
    if (!/batter(y|ies)/.test(t)) return null;
    if (/\b(what if|should i|would|could|is it|how (much|big|many)|which|do i need|worth)\b/.test(t)) return null;
    const cap = t.match(/(\d+(?:\.\d+)?)\s*-?\s*kwh\b/);
    const money = t.match(/£\s*(\d[\d,]*(?:\.\d+)?)\s*(k\b)?|(\d[\d,]*(?:\.\d+)?)\s*(k\s*)?(pounds|gbp)\b/);
    let cost = null;
    if (money) { cost = Number((money[1] || money[3]).replace(/,/g, '')) * ((money[2] || money[4]) ? 1000 : 1); if (!(cost > 0 && cost < 100000)) cost = null; }
    const capacity = cap ? Number(cap[1]) : null;
    if (capacity != null && !(capacity > 0 && capacity <= 60)) return null;
    if (/\b(remove|take (it |the battery )?out|delete|drop|get rid of|without (a |the )?batter|no batter)/.test(t)) return { type: 'battery-remove' };
    if (/^\s*(please |ok |okay )?(add|include|fit|install|put( in)?|use|give me|plan( for)?|go (with|for)|let'?s (add|have|go))\b/.test(t) || /\b(to|in|into) (my|the) (plan|design|system)\b/.test(t)) return { type: 'battery-add', capacity, cost };
    if (cost != null && /\b(cost|costs|price|priced|quote|quoted|paid|pay|is|was)\b/.test(t)) return { type: 'battery-cost', cost };
    return null;
  }

  /**
   * The built-in product guide (src/products.js), filtered to the plan: products with a size (or a stack of up to six
   * modules) within 0.8–2× the recommended battery; for an inverter-only question, systems that include the panels'
   * inverter. Alphabetical; at most 10.
   */
  function productGuide(P, capacity, inverterOnly) {
    const fits = (b) => {
      if (inverterOnly) return b.type !== 'ac-coupled';
      if (!capacity) return true;
      const opts = (b.capacity_options || []).slice();
      if (b.modular && opts.length) { const m = Math.min(...opts); for (let k = 2; k <= 6; k++) opts.push(m * k); } // modules can be stacked
      return opts.some(c => c >= capacity * 0.8 && c <= capacity * 2);
    };
    const items = P.brands.filter(fits).sort((a, b) => a.brand.localeCompare(b.brand)).slice(0, 10);
    return { checked: P.checkedLabel || P.checked, items, cost: P.cost || null, installer: P.installer || null };
  }

  /** What a question may use: see customer.js for how it is filled in */
  async function answer(question, ctx) {
    const q = String(question || '').trim();
    const off = ctx.offset || 0, today = todayOf(ctx.now, off);
    const when = parseWhen(q, ctx.now, off), kind = intent(q);
    const res = { text: '', note: '', range: null, intent: kind, when };
    const plan = ctx.plan, yr = ctx.year;
    const needPlan = !plan || !plan.panels;
    if (!q) { res.text = 'Type a question, for example “How much will I save?” or “How much power on 12 July?”.'; return res; }
    const act = parseAction(q);
    if (act && !needPlan) { res.action = act; res.intent = 'action'; return res; } // the page applies it and says what changed
    if (needPlan && kind !== 'howworks') { res.text = 'There is no solar plan for this site yet, so there is nothing to work out. Once you have placed some panels I can answer questions about what they make and save.'; res.chips = ['How does this work?']; return res; }

    // a question about particular dates: simulate them first
    let range = null;
    const wantsRange = !!when && ['energy', 'savings', 'co2', 'bestday', 'weather', 'appliance', 'sun', null].includes(kind);
    if (wantsRange) {
      try { range = await ctx.getRange(when.start, when.end); } catch (e) { res.text = 'I could not work out ' + when.label + ': ' + (e && e.message ? e.message : e) + '.'; return res; }
      res.range = { start: when.start, end: when.end };
      if (when.clamped) res.note = 'That is more than a year, so I used the first 12 months.';
    }
    const cur = range || ctx.range;
    const days = cur && cur.days || [];
    const vb = range ? verb(range, today) : null;
    const sorted = days.slice().sort((a, b) => b.kwh - a.kwh);
    const money = (r) => ctx.money ? ctx.money(r) : { total: 0, self: 0, export: 0 };
    const tail = (r) => { const k = kindOf(r); return KIND_NOTE[k] || ''; };

    switch (kind) {
      case 'savings': {
        if (range) {
          const v = money(range);
          res.text = `${range.label}: your panels ${vb} about **${nf(range.kwh, range.kwh < 100 ? 1 : 0)} kWh**, worth roughly **${gbp(v.total)}**${v.total > 0 ? ` (${gbp(v.self)} less on your bill and ${gbp(v.export)} from selling the rest)` : ''}.`;
          res.note = [res.note, tail(range)].filter(Boolean).join(' ');
        } else {
          res.text = `Your plan should save you about **${gbp(yr.savings)} a year**: ${gbp(yr.selfSaving)} off your electricity bill plus ${gbp(yr.exportIncome)} for the power you sell back. About ${nf(yr.selfShare * 100)}% of what your panels make is used in your home.`;
          res.note = `Worked out with electricity at ${nf(ctx.prices.importPrice, 1)}p per kWh and ${nf(ctx.prices.exportPrice, 1)}p for power you sell. Ask about a month or a day to see that period.`;
        }
        res.chips = ['How long until it pays for itself?', 'What if I add a battery?']; break;
      }
      case 'payback': {
        const p = yr.payback;
        res.text = p ? `Your plan should pay for itself in about **${nf(p, 1)} years**. After ${nf(yr.lifetime)} years you would be about **${gbp(yr.net)}** better off.` : `With these prices the plan does not quite pay for itself within ${nf(yr.lifetime)} years. An installer’s quote or a larger self-use share could change that.`;
        res.note = yr.batteryNoCost ? 'This includes the battery’s savings but not its price. Tell me what you were quoted, for example “the battery costs £3,500”, and I will include it.' : `Based on an installed cost of about ${gbp(yr.capex)}. Prices are in the details under “How this is worked out”.`;
        res.chips = ['How much will I save?', 'What if I add a battery?']; break;
      }
      case 'co2': {
        if (range) { const kg = range.kwh * ctx.carbon; res.text = `${range.label}: about **${nf(kg, kg < 100 ? 1 : 0)} kg of CO₂** avoided, from ${nf(range.kwh, range.kwh < 100 ? 1 : 0)} kWh of solar power.`; res.note = tail(range); }
        else { res.text = `Over a year your panels should avoid about **${nf(yr.co2kg / 1000, 2)} tonnes of CO₂**, by replacing grid electricity.`; res.note = `Uses ${nf(ctx.carbon * 1000)} g of CO₂ per kWh for UK grid electricity.`; }
        break;
      }
      case 'battery': {
        const st = ctx.storage, lower = q.toLowerCase();
        if (!st) {
          if (yr.battery) res.text = `With a ${nf(yr.battery.capacity)} kWh battery you would use about **${nf(yr.battery.selfShare * 100)}%** of your solar power at home instead of ${nf(yr.selfShare * 100)}%. That is roughly ${nf(yr.battery.extraKwh)} kWh more a year kept out of the grid.`;
          else res.text = 'I have not worked out a battery for this plan yet.';
          res.note = 'A battery stores spare daytime power for the evening. Whether it pays back depends on its price, which is not in this plan.';
          break;
        }
        const wantsInv = /inverter|hybrid/.test(lower), wantsBatt = /batter|storage|store/.test(lower) || !wantsInv;
        const parts = storageText(st, ctx, wantsBatt, wantsInv);
        res.text = parts.join(' ');
        if (wantsBatt) res.table = batteryTable(st.battery);
        res.note = storageNote(ctx, wantsBatt, wantsInv);
        res.chips = ['Which battery and inverter brands would suit me?', 'How long until it pays for itself?'];
        if (/\b(cost|costs|price|prices|how much (is|are|does|do) (a|the)? ?(battery|batteries|inverter))/.test(lower)) res.ai = 'products';
        break;
      }
      case 'brands': {
        const st = ctx.storage, B = st && st.battery.best, I = st && st.inverter.best;
        if (st && /capacit|size|how big|system/.test(q.toLowerCase())) { res.text = storageText(st, ctx, true, true).join(' '); res.table = batteryTable(st.battery); res.note = storageNote(ctx, true, true); }
        else res.text = st ? `For your plan the sizes to look for are ${B ? `a **${nf(B.capacity, B.capacity % 1 ? 1 : 0)} kWh battery** and ` : ''}a **${nf(I.size, I.size % 1 ? 2 : 0)} kW ${B ? 'hybrid ' : ''}inverter**${B ? ' (one box that runs the panels and the battery)' : ''}.` : 'I can look up brands that suit your plan.';
        res.ai = 'products';
        if (ctx.products && ctx.products.brands && ctx.products.brands.length) {
          const g = productGuide(ctx.products, B ? B.capacity : null, /inverter/i.test(q) && !/batter/i.test(q));
          res.guide = g;
          res.text += ` These brands make ${B ? 'batteries and hybrid inverters' : 'hybrid inverters'} in ${B ? 'that size' : 'those sizes'} and are fitted by UK installers. They are in alphabetical order: ARIEN does not recommend one over another.`;
          res.note = [`Details from each maker’s website, checked ${g.checked}.`, g.cost ? `Typical installed cost: ${g.cost.text} (${g.cost.source}, ${g.cost.date}).` : '', 'Prices and availability change: get two or three quotes from MCS-certified installers.'].filter(Boolean).join(' ');
        }
        res.chips = ['Add a battery to my plan', 'What size inverter do I need?'];
        break;
      }
      case 'selfuse': {
        res.text = `About **${nf(yr.selfShare * 100)}%** of what your panels make would be used in your home as it is made; the other ${nf((1 - yr.selfShare) * 100)}% goes to the grid and is paid for at ${nf(ctx.prices.exportPrice, 1)}p per kWh.`;
        res.chips = ['What if I add a battery?', 'How much will I save?']; break;
      }
      case 'sun': {
        res.show = true;
        res.text = range ? `Showing the sun for ${range.label}. Use the slider or press play to watch the shadows move across your panels.` : 'Showing the sun for the dates you have chosen. Use the slider or press play to watch the shadows move.';
        res.note = range ? tail(range) : '';
        break;
      }
      case 'shade': {
        const pct = yr.shadingPct || 0;
        if (pct < 0.005) res.text = `Nothing in your plan shades the panels in a way that changes the result: shade costs less than **0.5%** of the year’s power.`;
        else res.text = `Shade costs you about **${nf(pct * 100, 1)}%** of the year’s power${yr.shadingBy && yr.shadingBy.length ? `, mostly from ${yr.shadingBy[0].label}` : ''}.`;
        if (yr.shadingBy && yr.shadingBy.length > 1) res.note = 'Other causes: ' + yr.shadingBy.slice(1, 3).map(r => r.label).join(', ') + '.';
        res.chips = ['Show me the sun on 21 June', 'Show me the sun on 21 December']; break;
      }
      case 'bestday': {
        if (days.length > 1 && !(/\bmonths?\b/i.test(q) && !range)) {
          const best = sorted[0], worst = sorted[sorted.length - 1];
          res.text = `${cur.label}: the best day is **${dayLabel(best.date, today)}** with ${nf(best.kwh, 1)} kWh, and the quietest is ${dayLabel(worst.date, today)} with ${nf(worst.kwh, 1)} kWh.`;
          res.note = tail(cur);
        } else if (yr.monthly && yr.monthly.length === 12) {
          const mi = yr.monthly.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]);
          res.text = `Over a year, **${MON[mi[0][1]][0].toUpperCase() + MON[mi[0][1]].slice(1)}** is your best month (about ${nf(mi[0][0])} kWh) and **${MON[mi[11][1]][0].toUpperCase() + MON[mi[11][1]].slice(1)}** the quietest (about ${nf(mi[11][0])} kWh).`;
        } else res.text = 'Choose a few days and I can tell you which is best.';
        break;
      }
      case 'weather': {
        if (days.length > 1) {
          const best = sorted[0], worst = sorted[sorted.length - 1];
          res.text = `Panels keep working under cloud, just at lower power. In ${cur.label} your best day makes **${nf(best.kwh, 1)} kWh** and your dullest ${nf(worst.kwh, 1)} kWh (${dayLabel(worst.date, today)}).`;
          res.note = tail(cur);
        } else res.text = 'Panels keep working under cloud, just at lower power, and they make nothing at night. Pick a few days and I can show how much cloud changes the result.';
        break;
      }
      case 'appliance': {
        const best = ctx.bestWindow ? ctx.bestWindow(range || ctx.range) : null;
        if (best) res.text = `The best time to run big appliances is around **${best.from}–${best.to}** on ${best.dayLabel}: that is when your panels make the most, ${nf(best.kw, 1)} kW at the peak. Running them then uses your own solar power instead of the grid.`;
        else res.text = 'Around midday is usually best, when your panels make the most. Pick a day and I can tell you the best hours.';
        res.note = range ? tail(range) : '';
        break;
      }
      case 'plan': {
        res.text = `Your plan has **${nf(plan.panels)} panels** (${nf(plan.kwp, 2)} kW in total), ${plan.facing ? `facing ${plan.facing}` : 'facing the way you chose'}${plan.tilt != null ? `, tilted ${nf(plan.tilt)}°` : ''}${plan.mount ? `, ${plan.mount.toLowerCase()}` : ''}. Over a year it should make about ${nf(yr.kwh)} kWh.`;
        res.chips = ['How much will I save?', 'Does shade matter?']; break;
      }
      case 'howworks': {
        res.text = `Your panels’ power is worked out hour by hour: the sun’s position for the day, the weather (cloud, temperature, wind), and the shadows from anything around your panels. ${ctx.how ? ctx.how.summary : ''}`;
        res.note = ctx.how && ctx.how.detail ? ctx.how.detail : '';
        res.chips = ['How accurate is this?']; break;
      }
      default: { // energy, or a date with no topic
        if (range) {
          const one = days.length === 1;
          res.text = one ? `${range.label}: your panels ${vb} about **${nf(range.kwh, 1)} kWh**${(() => { const h = ctx.peakOf && ctx.peakOf(range.days[0]); return h ? `, at most around ${h.at} (${nf(h.kw, 1)} kW)` : ''; })()}.` : `${range.label}: your panels ${vb} about **${nf(range.kwh, range.kwh < 100 ? 1 : 0)} kWh** in total, ${nf(range.kwh / days.length, 1)} kWh a day on average.`;
          const share = ctx.annualUse ? range.kwh / days.length / (ctx.annualUse / 365) : null;
          if (share != null && isFinite(share)) res.text += share >= 1.5 ? ` That is about ${nf(share, 1)} times what a typical home uses over the same time.` : ` That is about ${nf(share * 100)}% of what a typical home uses over the same time.`;
          res.note = [res.note, tail(range)].filter(Boolean).join(' ');
          res.chips = ['How much is that worth?', 'Which is the best day?'];
        } else if (kind === 'energy' || kind == null && yr) {
          if (kind == null) { res.text = 'I did not quite follow that. You can ask things like:'; res.chips = SUGGESTED.slice(0, 5); res.fallback = true; res.ai = 'general'; break; }
          res.text = `Over a year your plan should make about **${nf(yr.kwh)} kWh**, which is ${nf(yr.specific)} kWh for every kW of panels. ${ctx.range ? `For ${ctx.range.label}, about ${nf(ctx.range.kwh, ctx.range.kwh < 100 ? 1 : 0)} kWh.` : ''}`;
          res.chips = ['How much will I save?', 'Which is the best month?'];
        }
      }
    }
    return res;
  }
  const SUGGESTED = ['How much will I save?', 'How long until it pays for itself?', 'How much power will I make tomorrow?', 'How much did my panels make last July?', 'Does shade matter?', 'When should I run the dishwasher?', 'What if I add a battery?', 'Which battery and inverter brands would suit me?', 'How does this work?'];

  const api = { parseWhen, intent, answer, parseAction, productGuide, labelRange, SUGGESTED, KIND_NOTE, kindOf, verbFor: (range, now, off = 0) => verb(range, todayOf(now, off)) };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ArienAsk = api;
})(typeof window !== 'undefined' ? window : globalThis);
