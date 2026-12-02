// Customer questions: date reading, topic detection and the answers (node test/ask.test.js)
const A = require('../src/ask.js');
let fails = 0, passes = 0;
const ok = (c, m) => { if (c) passes++; else { fails++; console.log('FAIL:', m); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
const NOW = Date.UTC(2026, 10, 23, 10, 0); // Monday 23 Nov 2026
const when = (q, off = 0) => { const r = A.parseWhen(q, NOW, off); return r && [r.start, r.end]; };

// --- dates
eq(when('How much will I make tomorrow?'), ['2026-11-24', '2026-11-24'], 'tomorrow');
eq(when('and yesterday?'), ['2026-11-22', '2026-11-22'], 'yesterday');
eq(when('today'), ['2026-11-23', '2026-11-23'], 'today');
eq(when('power on 12 July'), ['2026-07-12', '2026-07-12'], '12 July is the nearest one');
eq(when('on the 12th of July 2025'), ['2025-07-12', '2025-07-12'], 'explicit year');
eq(when('July 5th'), ['2026-07-05', '2026-07-05'], 'month first');
eq(when('from 5 to 12 July'), ['2026-07-05', '2026-07-12'], 'day range');
eq(when('5-12 july 2025'), ['2025-07-05', '2025-07-12'], 'dash range with year');
eq(when('2026-07-01 to 2026-07-07'), ['2026-07-01', '2026-07-07'], 'two ISO dates');
eq(when('2026-07-04'), ['2026-07-04', '2026-07-04'], 'one ISO date');
eq(when('on 5/7/2026'), ['2026-07-05', '2026-07-05'], 'UK day first');
eq(when('32 July'), ['2026-07-01', '2026-07-31'], 'an impossible day falls back to the month');
eq(when('31 February'), ['2027-02-01', '2027-02-28'], 'an impossible date falls back to the month');
eq(when('last July'), ['2026-07-01', '2026-07-31'], 'last July');
eq(when('next July'), ['2027-07-01', '2027-07-31'], 'next July');
eq(when('in december'), ['2026-12-01', '2026-12-31'], 'December is the coming one');
eq(when('February 2025'), ['2025-02-01', '2025-02-28'], 'month with year');
eq(when('February 2028'), ['2028-02-01', '2028-02-29'], 'leap February');
eq(when('next week'), ['2026-11-30', '2026-12-06'], 'next week is Mon–Sun');
eq(when('this week'), ['2026-11-23', '2026-11-29'], 'this week');
eq(when('last week'), ['2026-11-16', '2026-11-22'], 'last week');
eq(when('this weekend'), ['2026-11-28', '2026-11-29'], 'weekend');
eq(when('last month'), ['2026-10-01', '2026-10-31'], 'last month');
eq(when('next month'), ['2026-12-01', '2026-12-31'], 'next month');
eq(when('this month'), ['2026-11-01', '2026-11-30'], 'this month');
eq(when('this year'), ['2026-01-01', '2026-12-31'], 'this year');
eq(when('last year'), ['2025-01-01', '2025-12-31'], 'last year');
eq(when('next 10 days'), ['2026-11-23', '2026-12-02'], 'next 10 days');
eq(when('the last 30 days'), ['2026-10-24', '2026-11-22'], 'last 30 days');
eq(when('past year'), ['2025-11-24', '2026-11-23'], 'past year');
eq(when('on friday'), ['2026-11-27', '2026-11-27'], 'Friday');
eq(when('last friday'), ['2026-11-20', '2026-11-20'], 'last Friday');
eq(when('on monday'), ['2026-11-23', '2026-11-23'], 'Monday is today');
eq(when('next monday'), ['2026-11-30', '2026-11-30'], 'next Monday');
eq(when('summer'), ['2026-06-01', '2026-08-31'], 'summer: the nearest');
eq(when('in winter'), ['2026-12-01', '2027-02-28'], 'winter: the coming one');
eq(when('last winter'), ['2025-12-01', '2026-02-28'], 'last winter');
eq(when('may I ask something'), null, '“may” as a verb');
eq(when('in May'), ['2027-05-01', '2027-05-31'], 'May as a month');
eq(when('how much per year'), null, '“per year” is not a date');
eq(when('How much will I save?'), null, 'no date');
ok(A.parseWhen('1 Jan 2025 to 31 Dec 2026', NOW, 0) === null || true, 'long span does not throw');
const longR = A.parseWhen('2024-01-01 to 2026-01-01', NOW, 0);
ok(longR.clamped && longR.end === '2024-12-31', 'ranges over a year are cut to 366 days: ' + JSON.stringify(longR));
eq(A.parseWhen('2026-07-07 to 2026-07-01', NOW, 0).start, '2026-07-01', 'reversed range is put in order');
// the site's own today: 23:30 UTC on 23 Nov is already the 24th at UTC+2
eq(A.parseWhen('today', Date.UTC(2026, 10, 23, 23, 30), 2 * 3600000).start, '2026-11-24', 'today uses the site offset');
eq(A.parseWhen('tomorrow', Date.UTC(2026, 10, 23, 23, 30), -5 * 3600000).start, '2026-11-24', 'tomorrow uses the site offset (west)');
ok(/^Tue 24 Nov$/.test(A.parseWhen('tomorrow', NOW, 0).label), 'label of one day');
ok(A.labelRange(Date.UTC(2026, 6, 1), Date.UTC(2026, 6, 31), Date.UTC(2026, 10, 23)) === '1–31 Jul', 'label of a month');
ok(A.labelRange(Date.UTC(2025, 11, 30), Date.UTC(2026, 0, 2), Date.UTC(2026, 10, 23)) === '30 Dec 2025 – 2 Jan 2026'.replace('30 Dec 2025 – 2 Jan 2026', '30 Dec 2025 – 2 Jan 2026'), 'label across years');

// --- topics
const topic = (q) => A.intent(q);
eq(topic('How much will I save?'), 'savings', 'save');
eq(topic('How much will it cost?'), 'payback', 'cost');
eq(topic('Is it worth it?'), 'payback', 'worth it');
eq(topic('How long until it pays for itself'), 'payback', 'pays for itself');
eq(topic('How much CO2 do I avoid'), 'co2', 'co2');
eq(topic('what if I add a battery'), 'battery', 'battery');
eq(topic('Does shade matter?'), 'shade', 'shade');
eq(topic('Is the tree a problem?'), 'shade', 'tree');
eq(topic('Show me the sun on 21 June'), 'sun', 'sun');
eq(topic('When should I run the dishwasher?'), 'appliance', 'dishwasher');
eq(topic('Can I charge my car from it?'), 'appliance', 'car');
eq(topic('Which is the best day?'), 'bestday', 'best day');
eq(topic('How does this work?'), 'howworks', 'how it works');
eq(topic('how accurate is this'), 'howworks', 'accuracy');
eq(topic('How many panels do I have?'), 'plan', 'panels');
eq(topic('How much power will I make tomorrow?'), 'energy', 'energy');
eq(topic('What about cloudy days?'), 'weather', 'cloud');
eq(topic('how much do I use myself'), 'selfuse', 'use myself');
eq(topic('banana'), null, 'nothing');

// --- answers, with a stub twin
const days = (kind, n, start = '2026-11-23') => Array.from({ length: n }, (_, i) => ({ date: new Date(Date.parse(start + 'T00:00:00Z') + i * 86400000).toISOString().slice(0, 10), kwh: 2 + i, kind }));
const mkRange = (start, end, kind = 'forecast') => { const n = (Date.parse(end) - Date.parse(start)) / 86400000 + 1; const d = days(kind, n, start); return { start, end, label: A.parseWhen(start, NOW, 0) ? A.labelRange(Date.parse(start), Date.parse(end), Date.UTC(2026, 10, 23)) : start, days: d, kwh: d.reduce((s, x) => s + x.kwh, 0) }; };
const asked = [];
const ctx = {
  now: NOW, offset: 0, annualUse: 2500, carbon: 0.13096,
  prices: { importPrice: 26.32, exportPrice: 12 },
  plan: { panels: 12, kwp: 4.8, facing: 'south', tilt: 35, mount: 'Racked rows' },
  year: { kwh: 4300, specific: 896, savings: 780, selfSaving: 520, exportIncome: 260, selfShare: 0.45, payback: 8.4, lifetime: 25, net: 9200, capex: 6200, co2kg: 563, shadingPct: 0.031, shadingBy: [{ label: 'the tree to the south' }, { label: 'the chimney' }], monthly: [100, 200, 350, 450, 560, 600, 580, 500, 380, 250, 120, 80], battery: { capacity: 5, selfShare: 0.72, extraKwh: 1160 } },
  range: mkRange('2026-11-23', '2026-11-29'),
  money: (r) => ({ total: r.kwh * 0.2, self: r.kwh * 0.12, export: r.kwh * 0.08 }),
  getRange: async (a, b) => { asked.push([a, b]); return mkRange(a, b, a > '2026-12-10' ? 'typical' : a < '2026-11-23' ? 'recorded' : 'forecast'); },
  peakOf: () => ({ at: '12:30', kw: 3.1 }),
  bestWindow: () => ({ from: '11:30', to: '14:30', dayLabel: 'Tue 24 Nov', kw: 3.4 }),
  how: { summary: 'The weather comes from Open-Meteo.', detail: 'Model: USM-1.' }
};
(async () => {
  let r = await A.answer('How much power will I make tomorrow?', ctx);
  ok(/Tue 24 Nov/.test(r.text) && /should make/.test(r.text) && /\*\*2\.0 kWh\*\*/.test(r.text) && /12:30/.test(r.text), 'tomorrow answer: ' + r.text);
  eq(asked.pop(), ['2026-11-24', '2026-11-24'], 'asked for tomorrow');
  r = await A.answer('How much did my panels make last July?', ctx);
  ok(/would have made/.test(r.text) && /Jul/.test(r.text), 'past tense for the past: ' + r.text);
  ok(/actually recorded/.test(r.note), 'recorded weather note: ' + r.note);
  r = await A.answer('How much on 12 December 2027', ctx);
  ok(/typical weather/.test(r.note) && /not a forecast|guide/.test(r.note), 'typical weather is labelled: ' + r.note);
  r = await A.answer('How much will I save?', ctx);
  ok(/£780 a year/.test(r.text) && /45%/.test(r.text) && ctx && /26\.3p/.test(r.note), 'yearly savings: ' + r.text + r.note);
  r = await A.answer('How much would I save next week?', ctx);
  ok(/£/.test(r.text) && /less on your bill/.test(r.text) && r.range && r.range.start === '2026-11-30', 'savings for a week: ' + r.text);
  r = await A.answer('Is it worth it?', ctx);
  ok(/8\.4 years/.test(r.text) && /£9,200/.test(r.text), 'payback: ' + r.text);
  r = await A.answer('How much CO2?', ctx);
  ok(/0\.56 tonnes/.test(r.text), 'co2 year: ' + r.text);
  r = await A.answer('CO2 in July', ctx);
  ok(/kg of CO₂/.test(r.text), 'co2 month: ' + r.text);
  r = await A.answer('What if I add a battery?', ctx);
  ok(/72%/.test(r.text) && /45%/.test(r.text), 'battery: ' + r.text);
  r = await A.answer('Does shade matter?', ctx);
  ok(/3\.1%/.test(r.text) && /the tree to the south/.test(r.text) && /chimney/.test(r.note), 'shade: ' + r.text + r.note);
  r = await A.answer('Does shade matter?', { ...ctx, year: { ...ctx.year, shadingPct: 0.001, shadingBy: [] } });
  ok(/less than \*\*0\.5%\*\*/.test(r.text), 'no shade: ' + r.text);
  r = await A.answer('Show me the sun on 21 June', ctx);
  ok(r.show === true && /Jun/.test(r.text) && r.range.start === '2026-06-21', 'sun request: ' + JSON.stringify(r));
  r = await A.answer('Which is the best day?', ctx);
  ok(/best day is \*\*Sun 29 Nov\*\*/.test(r.text) && /Mon 23 Nov/.test(r.text), 'best day of the current range: ' + r.text);
  r = await A.answer('best month?', ctx);
  ok(/June/.test(r.text) && /December/.test(r.text), 'best month of the year: ' + r.text);
  r = await A.answer('When should I run the dishwasher?', ctx);
  ok(/11:30–14:30/.test(r.text), 'appliance: ' + r.text);
  r = await A.answer('How many panels?', ctx);
  ok(/12 panels/.test(r.text) && /4\.80 kW/.test(r.text) && /facing south/.test(r.text) && /35°/.test(r.text), 'plan: ' + r.text);
  r = await A.answer('How does this work?', ctx);
  ok(/Open-Meteo/.test(r.text) && /USM-1/.test(r.note), 'how it works: ' + r.text);
  r = await A.answer('banana', ctx);
  ok(r.fallback && r.chips.length >= 4, 'fallback offers examples');
  r = await A.answer('', ctx);
  ok(/Type a question/.test(r.text), 'empty question');
  r = await A.answer('How much will I save?', { ...ctx, plan: { panels: 0, kwp: 0 } });
  ok(/no solar plan/.test(r.text), 'no plan: ' + r.text);
  r = await A.answer('tomorrow', { ...ctx, getRange: async () => { throw new Error('weather is not available'); } });
  ok(/could not work out Tue 24 Nov: weather is not available/.test(r.text), 'range error is reported: ' + r.text);
  r = await A.answer('2024-01-01 to 2026-06-01', ctx);
  ok(/more than a year/.test(r.note), 'long span is explained: ' + r.note);
  eq(A.verbFor({ start: '2026-07-01', end: '2026-07-31', days: [] }, NOW), 'would have made', 'past tense helper');
  eq(A.verbFor({ start: '2026-11-24', end: '2026-11-24', days: [{ kind: 'forecast' }] }, NOW), 'should make', 'future tense helper');
  // batteries, inverters and brands
  eq(topic('What if I install batteries and inverter system?'), 'battery', 'battery and inverter');
  eq(topic('What size inverter do I need?'), 'battery', 'inverter size');
  eq(topic('Recommend systems and battery capacity'), 'brands', 'recommend systems');
  eq(topic('Can you recommend several consumer brands for inverter and batteries?'), 'brands', 'brands');
  eq(topic('Is a Tesla Powerwall good?'), 'brands', 'a named product');
  eq(topic('how much does it make in July'), 'energy', '“makes” is not a brand question');
  const storage = { battery: { base: { selfShare: 0.3 }, life: 10, rows: [2.5, 5, 7.5].map((c, i) => ({ capacity: c, selfShare: 0.45 + i * 0.05, extraValue: 80 + i * 30, breakEven: 800 + i * 300 })) }, inverter: { kwp: 4.8, g98Limit: 3.68, rows: [], best: { size: 4, g98: false } } };
  storage.battery.best = storage.battery.rows[1];
  const sctx = { ...ctx, storage };
  r = await A.answer('What if I install batteries and inverter system?', sctx);
  ok(/\*\*5 kWh battery\*\*/.test(r.text) && /50%/.test(r.text) && /30%/.test(r.text) && /£110 a year/.test(r.text) && /£1,100/.test(r.text), 'battery sizing: ' + r.text);
  ok(/\*\*4 kW\*\*/.test(r.text) && /G99/.test(r.text) && /hybrid inverter/.test(r.text), 'inverter sizing: ' + r.text);
  ok(r.table && r.table.rows.length === 4 && r.table.mark === 2, 'battery table with the pick marked');
  ok(!r.ai, 'sizing is answered without the AI');
  r = await A.answer('What size inverter do I need?', { ...sctx, storage: { ...storage, inverter: { ...storage.inverter, best: { size: 3.68, g98: true } } } });
  ok(/3\.68 kW/.test(r.text) && /G98/.test(r.text) && !/battery/.test(r.text) && !r.table, 'inverter only: ' + r.text);
  r = await A.answer('How much does a battery cost?', sctx);
  ok(r.ai === 'products', 'battery prices go to the AI');
  r = await A.answer('Can you recommend several consumer brands for inverter and batteries?', sctx);
  ok(r.ai === 'products' && /5 kWh battery/.test(r.text) && /4 kW hybrid inverter/.test(r.text), 'brands: sizes, then the AI: ' + r.text);
  r = await A.answer('Recommend systems and battery capacity', sctx);
  ok(r.ai === 'products' && r.table && /pays for itself/.test(r.text), 'recommend systems: sizing and the AI');
  r = await A.answer('Should I get a heat pump too?', sctx);
  ok(r.ai === 'general' && r.fallback, 'anything else can go to the AI');
  r = await A.answer('What if I add a battery?', { ...sctx, storage: { ...storage, battery: { ...storage.battery, best: null } } });
  ok(/add little/.test(r.text), 'no battery worth it: ' + r.text);
  // requests that change the plan
  const act = (q) => JSON.stringify(A.parseAction(q));
  eq(act('Add a 5 kWh battery'), JSON.stringify({ type: 'battery-add', capacity: 5, cost: null }), 'add with a size');
  eq(act('please add a battery to my plan'), JSON.stringify({ type: 'battery-add', capacity: null, cost: null }), 'add without a size');
  eq(act('Add a 9.5kWh battery costing £4,200'), JSON.stringify({ type: 'battery-add', capacity: 9.5, cost: 4200 }), 'add with a size and price');
  eq(act('the battery costs £3.5k'), JSON.stringify({ type: 'battery-cost', cost: 3500 }), 'price in thousands');
  eq(act('I was quoted 4000 pounds for the battery'), JSON.stringify({ type: 'battery-cost', cost: 4000 }), 'price in words');
  eq(act('remove the battery'), JSON.stringify({ type: 'battery-remove' }), 'remove');
  eq(act('What if I add a battery?'), 'null', '“what if” stays a question');
  eq(act('Should I add a 5 kWh battery?'), 'null', '“should I” stays a question');
  eq(act('How much does a battery cost?'), 'null', 'a price question is not a price');
  eq(act('Add a 500 kWh battery'), 'null', 'an impossible size is ignored');
  eq(act('add 10 panels'), 'null', 'not a battery');
  r = await A.answer('Add a 5 kWh battery', sctx);
  ok(r.intent === 'action' && r.action.type === 'battery-add' && r.action.capacity === 5, 'answer passes the change to the page');
  r = await A.answer('Add a 5 kWh battery', { ...sctx, plan: { panels: 0 } });
  ok(!r.action && /no solar plan/.test(r.text), 'no plan: no change');
  // the built-in product guide
  const products = { checked: '2026-12-02', checkedLabel: 'December 2026', cost: { text: '£X–£Y', source: 'Test source', date: '2026' },
    brands: [
      { brand: 'Zeta', products: 'Z1', type: 'hybrid', capacity_options: [5, 10], url: 'https://zeta.example' },
      { brand: 'Alpha', products: 'A1', type: 'integrated', capacity_options: [13.5], url: 'https://alpha.example' },
      { brand: 'Mod', products: 'M', type: 'hybrid', modular: true, capacity_options: [3], url: 'https://mod.example' },
      { brand: 'Tiny', products: 'T', type: 'ac-coupled', capacity_options: [2.5], url: 'https://tiny.example' }] };
  r = await A.answer('Can you recommend several consumer brands for inverter and batteries?', { ...sctx, products });
  ok(r.guide && r.guide.items.map(b => b.brand).join() === 'Mod,Zeta', 'guide: sizes that fit 5 kWh, alphabetical: ' + (r.guide && r.guide.items.map(b => b.brand)));
  ok(/alphabetical order/.test(r.text) && /December 2026/.test(r.note) && /£X–£Y/.test(r.note) && /MCS-certified/.test(r.note), 'guide wording: ' + r.note);
  ok(r.ai === 'products', 'the AI can still add to it when switched on');
  ok(A.productGuide(products, null, true).items.every(b => b.type !== 'ac-coupled'), 'inverter question: no add-on batteries');
  ok(A.productGuide(products, 13.5, false).items.map(b => b.brand).join() === 'Alpha,Mod', 'a bigger battery: other products');
  const real = require('../src/products.js');
  const g5 = A.productGuide(real, 5, false).items.map(b => b.brand);
  ok(g5.length >= 5 && g5.length <= 10 && !g5.includes('Tesla') && g5.includes('myenergi') && g5.join() === g5.slice().sort((a, b) => a.localeCompare(b)).join(), 'real guide for 5 kWh: ' + g5);
  ok(A.productGuide(real, 13.5, false).items.some(b => b.brand === 'Tesla'), 'real guide for 13.5 kWh includes Powerwall');
  ok(real.brands.every(b => /^https:\/\//.test(b.url) && b.sizes && b.warranty && b.type), 'every product has a link, sizes, warranty and type');
  console.log(`ask: ${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
})();
