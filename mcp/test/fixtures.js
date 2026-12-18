/**
 * Offline weather for tests: answers every Open-Meteo request with saved Buckingham weather from the twin's
 * weather-data branch (7-day forecast and 12 months of ERA5, cached 16 Dec 2026), whatever variables were asked for.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';

export function fixtureFetch(dir) {
  const load = (name) => JSON.parse(gunzipSync(readFileSync(path.join(dir, name + '.json.gz'))).toString('utf8'));
  const files = { forecast: load('forecast'), year: load('year') };
  return async (url) => {
    const u = String(url);
    let body;
    if (/geocoding-api/.test(u)) body = { results: [{ name: 'Buckingham', admin1: 'England', country: 'United Kingdom', latitude: 51.99564, longitude: -0.99063 }] };
    else if (/air-quality-api/.test(u)) { const j = /start_date/.test(u) ? files.year : files.forecast; body = { ...j, hourly: { time: j.hourly.time, aerosol_optical_depth: j.hourly.aerosol_optical_depth } }; }
    else body = /archive-api/.test(u) ? files.year : files.forecast;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}
