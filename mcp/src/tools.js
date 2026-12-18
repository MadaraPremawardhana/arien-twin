/**
 * ARIEN MCP tools. Each tool returns a short text summary, the full result as JSON text (for clients that
 * only read text) and the same object as structuredContent (for clients that read structured results).
 */
import { z } from 'zod';
import * as E from './engine.js';

const H = 3600000;
const PANEL_IDS = E.PN.LIST.map(p => p.id);

export const INSTRUCTIONS = `ARIEN builds physics-based digital twins for solar (PV) forecasting: point it at a roof and get an hourly 7-day forecast or a 12-month yield estimate, with no historical generation data.
These tools run the same model code as the ARIEN digital twin (twin commit ${E.TWIN_COMMIT.slice(0, 7)}).
- Give a location (latitude/longitude, or call arien_find_location first) and the system: kWp or panel count, tilt and azimuth (compass bearing the panels face; 180 = south).
- Power is AC after system losses (default 14%). Panels are treated as unshaded unless shading_pct is given; the 3D twin's per-cell ray-traced shading is not available through these tools.
- The default model is Real-World-GHI, the twin's default. Bálint (placeholder constants), USM-1 and SNN-1 are experimental: do not present their figures as ARIEN's forecast.
- Thesis validation: reliable to about 4 days ahead on two UK rooftops. Days 5-7 are indicative. Overcast days are hardest.
- Money figures use UK defaults (GBP, Ofgem price cap) unless the user gives their own prices. They are estimates, not financial advice; recommend quotes from MCS-certified installers.
- Lead with recommendations (e.g. the best hours to run appliances), then the numbers.`;

// ------------------------------------------------------------------ shared input schema
const systemShape = {
  latitude: z.number().min(-90).max(90).describe('Site latitude in decimal degrees'),
  longitude: z.number().min(-180).max(180).describe('Site longitude in decimal degrees'),
  kwp: z.number().positive().max(10000).optional().describe('System size in kWp (peak DC power). Give this or panel_count.'),
  panel_count: z.number().int().positive().max(20000).optional().describe('Number of panels; kWp = panel_count × the panel model\'s rated power'),
  panel_model: z.enum(PANEL_IDS).optional().describe(`Panel from ARIEN's library (default ${E.PN.DEFAULT_ID}). Sets efficiency and temperature coefficient.`),
  tilt_deg: z.number().min(0).max(90).default(35).describe('Panel tilt from horizontal, degrees (default 35)'),
  azimuth_deg: z.number().min(0).max(360).default(180).describe('Compass bearing the panels face: 90 east, 180 south, 270 west (default 180)'),
  system_losses_pct: z.number().min(0).max(50).default(14).describe('Inverter, cabling, soiling and mismatch losses, % (default 14, the PVGIS example)'),
  shading_pct: z.number().min(0).max(95).default(0).describe('Flat shading loss to apply, % of irradiance (default 0 = unshaded)')
};
const modelEnum = z.enum(E.MODEL_KEYS);

function resolveSystem(a) {
  const panel = a.panel_model || E.PN.DEFAULT_ID, p = E.PN.byId(panel);
  let kwp = a.kwp;
  if (kwp == null && a.panel_count != null) kwp = a.panel_count * p.wp / 1000;
  if (kwp == null) throw new UserError('Give the system size: kwp, or panel_count (with panel_model if not the default).');
  return { lat: a.latitude, lon: a.longitude, tilt: a.tilt_deg ?? 35, azimuth: a.azimuth_deg ?? 180, kwp, panel,
    lossesPct: a.system_losses_pct ?? 14, shadingPct: a.shading_pct ?? 0 };
}
const describeSystem = (sys) => ({ latitude: sys.lat, longitude: sys.lon, kwp: E.round(sys.kwp, 3), panel_model: sys.panel, tilt_deg: sys.tilt,
  azimuth_deg: sys.azimuth, system_losses_pct: sys.lossesPct, shading_pct: sys.shadingPct });

class UserError extends Error {}

const ATTRIBUTION = 'Weather: Open-Meteo.com (CC BY 4.0). Models: ARIEN digital twin (thesis physics pathways, University of Buckingham, 2026).';
const sources = () => ({ attribution: ATTRIBUTION, twin_commit: E.TWIN_COMMIT.slice(0, 7), weather_plan: E.settings().fixtures ? 'saved test weather' : (E.settings().commercialWeather ? 'Open-Meteo commercial' : 'Open-Meteo free (non-commercial)') });

function result(summary, data) {
  return { content: [{ type: 'text', text: summary }, { type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}
function failure(msg) { return { content: [{ type: 'text', text: msg }], isError: true }; }
const wrap = (fn) => async (args) => {
  try { return await fn(args); }
  catch (e) { return failure(e instanceof UserError ? e.message : `ARIEN could not complete this: ${e.message}`); }
};
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

// ------------------------------------------------------------------ Plane A (optional)
/** SNN-1 forecast from the Plane A service, when ARIEN_PLANE_A_URL is set (the twin's principle: ask Plane A, don't duplicate) */
async function planeASnn(sys) {
  const base = (E.planeAUrl() || '').replace(/\/$/, ''); if (!base) return null;
  const r = await E.httpFetch(base + '/v1/forecast/snn', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ latitude: sys.lat, longitude: sys.lon, tilt: sys.tilt, azimuth: sys.azimuth, kwp: sys.kwp }) });
  if (!r.ok) throw new Error(`Plane A answered HTTP ${r.status}`);
  const j = await r.json();
  return { times: j.hourly.time.map(t => Date.parse(t)), ac: j.hourly.kw.map(v => v * (1 - sys.shadingPct / 100)) };
}

// ------------------------------------------------------------------ helpers
function daily(series, times, kw, fromT) {
  const days = new Map();
  times.forEach((t, i) => {
    if (t <= fromT) return;
    const d = E.localDate(series, t - H / 2);
    const o = days.get(d) || days.set(d, { date: d, kwh: 0, peak_kw: 0, peak_at: null, hours: 0, cloud: 0, nCloud: 0 }).get(d);
    o.kwh += kw[i]; o.hours++;
    if (kw[i] > o.peak_kw) { o.peak_kw = kw[i]; o.peak_at = E.localIso(series, t - H / 2); }
    const ci = series.time.indexOf(t); if (ci >= 0 && series.cloud && series.cloud[ci] != null) { o.cloud += series.cloud[ci]; o.nCloud++; }
  });
  return [...days.values()].map(o => ({ date: o.date, kwh: E.round(o.kwh, 2), peak_kw: E.round(o.peak_kw, 2), peak_at: o.peak_at,
    mean_cloud_pct: o.nCloud ? Math.round(o.cloud / o.nCloud) : null, complete: o.hours >= 23 }));
}

// ------------------------------------------------------------------ tools
export function registerTools(server) {
  server.registerTool('arien_find_location', {
    title: 'Find a location',
    description: 'Look up a town, city or postcode area and return candidate coordinates for the other ARIEN tools. Use when the user names a place instead of giving latitude and longitude.',
    inputSchema: { query: z.string().min(2).max(120).describe('Place name, e.g. "Buckingham" or "Milton Keynes, UK"') },
    annotations: { ...RO, title: 'Find a location' }
  }, wrap(async ({ query }) => {
    const r = await E.geocode(query);
    if (!r.length) return failure(`No places found for "${query}". Try a nearby town or add the country.`);
    const data = { query, candidates: r.map(x => ({ name: x.name, region: x.admin, latitude: E.round(x.lat, 5), longitude: E.round(x.lon, 5) })), source: 'Open-Meteo geocoding (GeoNames)' };
    return result(`Found ${r.length} place(s); first: ${r[0].name}, ${r[0].admin} (${r[0].lat.toFixed(4)}, ${r[0].lon.toFixed(4)}).`, data);
  }));

  server.registerTool('arien_solar_forecast', {
    title: 'Solar forecast, next 7 days',
    description: 'Hourly and daily solar generation forecast for the next 7 days for a PV system at a location, from weather forecasts and ARIEN\'s physics models (no generation history needed). Also returns the best times to run appliances or charge an EV on solar.',
    inputSchema: {
      ...systemShape,
      model: modelEnum.default(E.DEFAULT_MODEL).describe('Irradiance model (default rwghi). See arien_model_info.'),
      include_hourly: z.boolean().default(false).describe('Include the hour-by-hour kW series (larger answer)'),
      annual_use_kwh: z.number().positive().max(1e6).default(2500).describe('Household electricity use per year, for the appliance recommendations (default 2,500 kWh, Ofgem typical)')
    },
    annotations: { ...RO, title: 'Solar forecast, next 7 days' }
  }, wrap(async (a) => {
    const sys = resolveSystem(a), model = a.model || E.DEFAULT_MODEL;
    const { series, notes } = await E.getWeather('forecast', sys.lat, sys.lon, { usm: model === 'usm1', snn: model === 'snn1' });
    let times = series.time, ac, engine = 'ARIEN twin engine (in this server)';
    const pa = model === 'snn1' ? await planeASnn(sys).catch(e => { notes.push('Plane A unavailable, used the local copy: ' + e.message); return null; }) : null;
    if (pa) { times = pa.times; ac = pa.ac; engine = 'ARIEN Plane A forecasting service'; }
    else {
      const r = await E.simulate(series, sys, [model]);
      if (r.skipped[model]) throw new UserError([r.skipped[model], ...notes].join(' '));
      ac = r.ac[model];
    }
    const now = E.now();
    const startOfToday = Date.parse(E.localDate(series, now) + 'T00:00:00Z') - E.offsetAt(series, now);
    const days = daily(series, times, ac, startOfToday).slice(0, 7);
    days.forEach((d, i) => { d.confidence = i <= 3 ? 'validated range (days 1-4)' : 'indicative (days 5-7)'; });
    const starts = times.map(t => t - H);
    const recos = E.FN.recommend(starts, Array.from(ac), { utcOffsetMs: E.offsetAt(series, now), annualUse: a.annual_use_kwh ?? 2500, now, days: 3 })
      .map(d => ({ date: E.localDate(series, d.day + 12 * H), solar_kwh: E.round(d.generation, 1), surplus_kwh: E.round(d.surplus, 1),
        best_times: d.devices.filter(x => x.start != null && x.share > 0.05).map(x => ({ appliance: x.label, from: E.localIso(series, x.start), to: E.localIso(series, x.end), solar_share_pct: Math.round(x.share * 100) })) }));
    const total = days.reduce((t, d) => t + d.kwh, 0);
    const data = {
      system: describeSystem(sys), model: { key: model, label: E.MODELS[model].label, status: E.MODELS[model].status }, engine,
      timezone: series.tzName, units: { kwh: 'AC kWh per local day', kw: 'mean AC kW over the hour' },
      total_kwh: E.round(total, 1), days, recommendations: recos,
      hourly: a.include_hourly ? times.map((t, i) => ({ time: E.localIso(series, t - H), kw: E.round(ac[i], 3) })).filter(h => Date.parse(h.time) >= startOfToday) : undefined,
      weather_source: series.source + (series.fromCache ? ' (ARIEN cache)' : ''), notes: [...notes, ...(sys.shadingPct ? [] : ['Unshaded: real roofs often lose 5-20% to nearby objects.'])],
      ...sources()
    };
    const best = days.filter(d => d.complete).sort((x, y) => y.kwh - x.kwh)[0];
    const tip = recos[0] && recos[0].best_times[0] ? ` Best solar window today/next: ${recos[0].best_times[0].appliance} ${recos[0].best_times[0].from.slice(11, 16)}-${recos[0].best_times[0].to.slice(11, 16)} on ${recos[0].date}.` : '';
    return result(`${E.round(sys.kwp, 2)} kWp at ${sys.lat.toFixed(3)}, ${sys.lon.toFixed(3)}: about ${E.round(total, 0)} kWh over ${days.length} days (${E.MODELS[model].label}).${best ? ` Best day ${best.date}, ${best.kwh} kWh.` : ''}${tip}`, data);
  }));

  server.registerTool('arien_annual_yield', {
    title: 'Annual yield and savings',
    description: 'Estimate a PV system\'s yearly and monthly generation from the last 12 months of recorded (ERA5) weather, with optional savings, payback and CO2 using UK defaults or the user\'s prices. Takes about 1-5 seconds.',
    inputSchema: {
      ...systemShape,
      model: modelEnum.default(E.DEFAULT_MODEL).describe('Irradiance model (default rwghi)'),
      include_finance: z.boolean().default(true).describe('Add self-use, savings, payback and CO2'),
      annual_use_kwh: z.number().positive().max(1e6).optional().describe('Electricity use per year, kWh (default 2,500)'),
      import_price_p: z.number().min(0).max(200).optional().describe('Import price, pence per kWh (default 26.32, Ofgem cap Q4 2026)'),
      export_price_p: z.number().min(0).max(200).optional().describe('Export price, pence per kWh (default 12)'),
      install_cost_gbp: z.number().positive().optional().describe('Quoted installed cost, GBP. Without it, a UK estimate by system size is used.')
    },
    annotations: { ...RO, title: 'Annual yield and savings' }
  }, wrap(async (a) => {
    const sys = resolveSystem(a), model = a.model || E.DEFAULT_MODEL;
    const { series, notes } = await E.getWeather('year', sys.lat, sys.lon, { usm: model === 'usm1', snn: model === 'snn1' });
    const r = await E.simulate(series, sys, [model]);
    if (r.skipped[model]) throw new UserError([r.skipped[model], ...notes].join(' '));
    const ac = r.ac[model], dc = r.dc[model];
    const months = new Array(12).fill(0);
    r.times.forEach((t, i) => { months[new Date(t - H / 2 + E.offsetAt(series, t)).getUTCMonth()] += ac[i]; });
    const total = ac.reduce((s, v) => s + v, 0), dcTotal = dc.reduce((s, v) => s + v, 0);
    const data = { system: describeSystem(sys), model: { key: model, label: E.MODELS[model].label, status: E.MODELS[model].status },
      period: { from: E.localDate(series, series.time[0] - H), to: E.localDate(series, series.time.at(-1) - H) },
      annual_kwh: E.round(total, 0), specific_yield_kwh_per_kwp: E.round(total / sys.kwp, 0),
      monthly_kwh: Object.fromEntries(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((m, i) => [m, E.round(months[i], 0)])),
      weather_source: series.source + (series.fromCache ? ' (ARIEN cache)' : ''), notes: [...notes, 'One recorded year, not a long-term average: a single year can differ by about ±5-10%.'], ...sources() };
    let fin = '';
    if (a.include_finance !== false) {
      const assumptions = { systemLosses: sys.lossesPct };
      if (a.annual_use_kwh) assumptions.annualUse = a.annual_use_kwh;
      if (a.import_price_p != null) assumptions.importPrice = a.import_price_p;
      if (a.export_price_p != null) assumptions.exportPrice = a.export_price_p;
      if (a.install_cost_gbp) assumptions.totalCostOverride = a.install_cost_gbp;
      const A = { ...E.FN.DEFAULTS, ...assumptions };
      const load = E.FN.loadProfile(r.times.map(t => t - H), A.annualUse, E.offsetAt(series, r.times[0]));
      const sc = E.FN.selfConsumption(Array.from(ac), load, null);
      const cf = E.FN.cashflow({ kwp: sys.kwp, annualDcKWh: dcTotal, selfUseShare: sc.selfUseShare, assumptions });
      const y1 = cf.years[0];
      data.finance = { currency: 'GBP', installed_cost_gbp: E.round(cf.capex, 0), cost_is_estimate: !a.install_cost_gbp,
        self_use_pct: E.round(sc.selfUseShare * 100, 0), year1_saving_gbp: E.round(y1.selfSaving + y1.exportIncome, 0),
        payback_years: E.round(cf.payback, 1), co2_avoided_kg_year1: E.round(y1.generation * A.carbonFactor, 0),
        lifetime_net_gbp: E.round(cf.totals(cf.lifetime).net, 0), lifetime_years: cf.lifetime,
        assumptions: { annual_use_kwh: A.annualUse, import_price_p: A.importPrice, export_price_p: A.exportPrice, import_price_rise_pct_yr: A.priceInflation,
          degradation_first_year_pct: A.firstYearDegradation, degradation_pct_yr: A.degradation, inverter_replacement_gbp: A.inverterReplacement, inverter_year: A.inverterYear },
        disclaimer: 'Estimate, not financial advice. Get quotes from MCS-certified installers.' };
      fin = ` Saves about £${data.finance.year1_saving_gbp} in year 1; payback ${data.finance.payback_years ?? 'beyond lifetime'} years.`;
    }
    return result(`${E.round(sys.kwp, 2)} kWp: about ${data.annual_kwh} kWh a year (${data.specific_yield_kwh_per_kwp} kWh/kWp, ${E.MODELS[model].label}, weather ${data.period.from} to ${data.period.to}).${fin}`, data);
  }));

  server.registerTool('arien_compare_models', {
    title: 'Compare ARIEN models',
    description: 'Run every ARIEN irradiance model (5 thesis physics pathways, the seasonal rule, experimental USM-1 and SNN-1) on the same site and show the spread, with each model\'s accuracy on measured UK homes. Use for research, due diligence or explaining forecast uncertainty.',
    inputSchema: { ...systemShape, horizon: z.enum(['forecast', 'year']).default('forecast').describe('forecast = next 7 days; year = last 12 months (slower)') },
    annotations: { ...RO, title: 'Compare ARIEN models' }
  }, wrap(async (a) => {
    const sys = resolveSystem(a), horizon = a.horizon || 'forecast';
    const { series, notes } = await E.getWeather(horizon, sys.lat, sys.lon, { usm: true, snn: await E.snnCovers(sys.lat, sys.lon) });
    const r = await E.simulate(series, sys, E.MODEL_KEYS);
    const from = horizon === 'forecast' ? (Date.parse(E.localDate(series, E.now()) + 'T00:00:00Z') - E.offsetAt(series, E.now())) : -Infinity;
    const rows = E.MODEL_KEYS.filter(k => r.ac[k]).map(k => ({ key: k, label: E.MODELS[k].label, kind: E.MODELS[k].kind, status: E.MODELS[k].status,
      kwh: E.round(r.ac[k].reduce((s, v, i) => s + ((horizon === 'year' || (r.times[i] > from && r.times[i] <= from + 7 * 24 * H)) ? v : 0), 0), horizon === 'year' ? 0 : 1), benchmark: E.benchmarkFor(k) }));
    const vals = rows.map(x => x.kwh).sort((x, y) => x - y), med = vals.length ? (vals[(vals.length - 1) >> 1] + vals[vals.length >> 1]) / 2 : 0;
    rows.forEach(x => { x.vs_median_pct = med ? E.round((x.kwh / med - 1) * 100, 1) : null; });
    const data = { system: describeSystem(sys), horizon, units: 'AC kWh', median_kwh: E.round(med, 1), models: rows,
      skipped: Object.entries(r.skipped).map(([k, why]) => ({ key: k, why })),
      benchmark_about: `${E.BENCHMARK.what}; ${E.BENCHMARK.n_test_systems} systems, ${E.BENCHMARK.years.test}, ${E.BENCHMARK.hours} daylight hours; twin models unshaded and uncalibrated (14% losses).`,
      notes: [...notes, 'Learned models (GRU, MLP) beat every numerical model by 12-15% RMSE in the benchmark but are not served here.'], ...sources() };
    const lo = rows.reduce((m, x) => (x.kwh < m.kwh ? x : m), rows[0]), hi = rows.reduce((m, x) => (x.kwh > m.kwh ? x : m), rows[0]);
    return result(`${rows.length} models, ${horizon === 'year' ? 'last 12 months' : 'next 7 days'}: ${lo.kwh} kWh (${lo.label}) to ${hi.kwh} kWh (${hi.label}); median ${E.round(med, 1)} kWh.`, data);
  }));

  server.registerTool('arien_size_battery_and_inverter', {
    title: 'Battery and inverter sizing',
    description: 'Size a home battery and inverter from a year of the site\'s simulated hourly solar against a typical household\'s use: self-use with each battery size, extra value a year, the price at which it pays back over 10 years, and the smallest inverter that clips under 1% (with UK G98/G99 notes).',
    inputSchema: {
      ...systemShape,
      annual_use_kwh: z.number().positive().max(1e6).default(2500).describe('Household electricity use per year, kWh'),
      import_price_p: z.number().min(0).max(200).default(26.32).describe('Import price, p/kWh'),
      export_price_p: z.number().min(0).max(200).default(12).describe('Export price, p/kWh')
    },
    annotations: { ...RO, title: 'Battery and inverter sizing' }
  }, wrap(async (a) => {
    const sys = resolveSystem(a);
    const { series, notes } = await E.getWeather('year', sys.lat, sys.lon);
    const r = await E.simulate(series, sys, [E.DEFAULT_MODEL]);
    const A = { ...E.FN.DEFAULTS, annualUse: a.annual_use_kwh ?? 2500, importPrice: a.import_price_p ?? 26.32, exportPrice: a.export_price_p ?? 12, systemLosses: sys.lossesPct };
    const load = E.FN.loadProfile(r.times.map(t => t - H), A.annualUse, E.offsetAt(series, r.times[0]));
    const b = E.FN.batteryOptions(Array.from(r.ac[E.DEFAULT_MODEL]), load, A), inv = E.FN.inverterOptions(Array.from(r.dc[E.DEFAULT_MODEL]), sys.kwp);
    const data = { system: describeSystem(sys), model: E.MODELS[E.DEFAULT_MODEL].label,
      battery: { without_battery_self_use_pct: E.round(b.base.selfShare * 100, 0), recommended_kwh: b.best ? b.best.capacity : null,
        options: b.rows.map(x => ({ capacity_kwh: x.capacity, power_kw: x.power, self_use_pct: E.round(x.selfShare * 100, 0), self_sufficiency_pct: E.round(x.selfSufficiency * 100, 0),
          extra_kwh_used_at_home: E.round(x.extraKwh, 0), extra_value_gbp_year: E.round(x.extraValue, 0), cycles_year: E.round(x.cycles, 0), pays_back_if_installed_under_gbp: E.round(x.breakEven, 0) })),
        rule: 'Recommended: the largest size whose last 2.5 kWh still adds at least a quarter as much per kWh as the first. Break-even over 10 years, flat prices, no discounting, 90% round trip.' },
      inverter: { recommended_kw: inv.best ? inv.best.size : null, recommended_within_g98: inv.best ? inv.best.g98 : null,
        options: inv.rows.map(x => ({ size_kw: x.size, clipping_pct: E.round(x.clipShare * 100, 2), dc_ac_ratio: E.round(x.ratio, 2), g98: x.g98 })),
        grid_rules: 'GB: up to 16 A per phase (3.68 kW) under G98, fit then notify the DNO within 28 days; above that a G99 application is needed before connecting.',
        caveat: 'Hourly means hide short peaks, so real clipping is a little higher.' },
      notes, disclaimer: 'Estimate, not financial advice. Get quotes from MCS-certified installers.', ...sources() };
    return result(`Battery: ${data.battery.recommended_kwh ?? 'none'} kWh recommended (self-use ${data.battery.without_battery_self_use_pct}% without). Inverter: ${data.inverter.recommended_kw} kW${data.inverter.recommended_within_g98 ? ' (within G98)' : ' (G99 application needed)'}.`, data);
  }));

  server.registerTool('arien_model_info', {
    title: 'ARIEN models, panels and accuracy',
    description: 'Describe ARIEN\'s forecasting models, their accuracy on measured UK homes, the panel library and the default assumptions. No weather call.',
    inputSchema: { topic: z.enum(['models', 'panels', 'assumptions', 'all']).default('all') },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'ARIEN models, panels and accuracy' }
  }, wrap(async ({ topic = 'all' }) => {
    const data = { about: 'ARIEN: physics-based digital twins for short-term solar forecasting. Spinout from Dr Madara Premawardhana\'s PhD (University of Buckingham, 2026).' };
    if (topic === 'models' || topic === 'all') {
      data.default_model = E.DEFAULT_MODEL;
      data.models = E.MODEL_KEYS.map(k => ({ key: k, ...E.MODELS[k], benchmark: E.benchmarkFor(k) }));
      data.benchmark = { what: E.BENCHMARK.what, dataset: E.BENCHMARK.dataset, test_year: E.BENCHMARK.years.test, systems: E.BENCHMARK.n_test_systems, hours: E.BENCHMARK.hours,
        learned_reference: Object.fromEntries(['gru', 'mlp', 'physics_proxy'].map(k => [k, E.benchmarkFor(k)])) };
      data.thesis = 'Validated on two UK rooftops (2023-2024): reliable to about 4 days ahead (Theil U2 < 0.1), beat LSTM/GRU/Bi-LSTM/ANN baselines there.';
      try { const c = E.snnCard(); data.snn1_card = { trained: c.trained, test_rmse: c.test && c.test.snn ? E.round(c.test.snn.RMSE, 3) : null, covers: c.covers, pilot: c.pilot }; } catch (e) { /* model file missing */ }
    }
    if (topic === 'panels' || topic === 'all') data.panels = E.PN.LIST.map(p => ({ id: p.id, maker: p.maker, name: p.name, wp: p.wp, efficiency_pct: E.round(p.eff * 100, 1), temp_coeff_pct_per_c: p.gamma, tech: p.tech, source: p.source }));
    if (topic === 'assumptions' || topic === 'all') data.assumptions = { ...E.FN.DEFAULTS, sources: E.FN.SOURCES };
    data.twin_commit = E.TWIN_COMMIT.slice(0, 7);
    return result(`ARIEN ${topic}: ${E.MODEL_KEYS.length} models, ${E.PN.LIST.length} panels in the library.`, data);
  }));
}

// ------------------------------------------------------------------ prompts (optional for clients that show them)
export function registerPrompts(server) {
  server.registerPrompt('solar_site_report', {
    title: 'Solar site report',
    description: 'Ask the assistant to build a homeowner-friendly report for a site with ARIEN\'s tools',
    argsSchema: { place: z.string().describe('Address area, town or coordinates'), kwp: z.string().describe('System size in kWp') }
  }, ({ place, kwp }) => ({ messages: [{ role: 'user', content: { type: 'text', text:
    `Use the ARIEN tools to write a short solar report for a ${kwp} kWp system at ${place}. Find the location, get the 7-day forecast and the annual yield with savings, and the battery and inverter sizing. Lead with what the homeowner should do (best times to use power this week, whether a battery is worth it), then the figures. Say which figures are estimates and suggest MCS-certified installer quotes.` } }] }));
}
