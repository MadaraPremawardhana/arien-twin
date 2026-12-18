/**
 * Build the downloads served by the website (web/ai/):
 *   arien-mcp.mjs  one-file MCP server for Node 20+ (stdio, or --http): no npm install needed
 *   arien.mcpb     Claude Desktop extension (one-click install; Claude Desktop brings its own Node)
 *
 *   cd mcp && npm install && npm run build
 * Then run the tests against the built file: ARIEN_MCP_ENTRY=../web/ai/arien-mcp.mjs npm test
 */
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, copyFileSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sourceHash } from './scripts/source-hash.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '../web/ai');
const STAGE = path.join(HERE, 'build/mcpb');
const pkg = JSON.parse(readFileSync(path.join(HERE, 'package.json'), 'utf8'));
// The last commit that changed the twin's model code: the bundle runs exactly that code.
const build_id = sourceHash();
const twin = execFileSync('git', ['log', '-1', '--format=%h', '--', '../src'], { cwd: HERE }).toString().trim() || 'source';

// Keep the Worker's stamp in step (wrangler.toml [define])
const wt = path.join(HERE, 'wrangler.toml');
writeFileSync(wt, readFileSync(wt, 'utf8').replace(/__TWIN_COMMIT__ = .*/, `__TWIN_COMMIT__ = '"${twin}"'`));
mkdirSync(OUT, { recursive: true });
const file = path.join(OUT, 'arien-mcp.mjs');
await build({
  entryPoints: [path.join(HERE, 'src/node.js')], outfile: file, bundle: true, platform: 'node', format: 'esm', target: 'node20',
  minify: true, legalComments: 'linked', define: { __TWIN_COMMIT__: JSON.stringify(twin), __BUILD_ID__: JSON.stringify(build_id) },
  // The twin's modules are CommonJS; snn.js may require('zlib'). Give the ES module bundle a real require().
  banner: { js: `// ARIEN MCP server ${pkg.version} (twin models ${twin}). https://madarapremawardhana.github.io/arien-twin/web/ai/\n// (c) 2026 Madara Premawardhana. MIT licence. See arien-mcp.mjs.LEGAL.txt for bundled third-party licences.\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);` },
  logLevel: 'warning'
});

// Vercel Function: the same server, self-contained, in api/ (the Vercel project's root directory is mcp/)
await build({
  entryPoints: [path.join(HERE, 'src/vercel.js')], outfile: path.join(HERE, 'api/mcp.js'), bundle: true, platform: 'node', format: 'esm', target: 'node20',
  minify: true, legalComments: 'linked', define: { __TWIN_COMMIT__: JSON.stringify(twin), __BUILD_ID__: JSON.stringify(build_id) },
  banner: { js: `// ARIEN MCP server ${pkg.version} for Vercel (twin models ${twin}). Built by mcp/build.mjs from src/vercel.js: do not edit.\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);` },
  logLevel: 'warning'
});

// Claude Desktop extension
rmSync(STAGE, { recursive: true, force: true });
mkdirSync(path.join(STAGE, 'server'), { recursive: true });
copyFileSync(file, path.join(STAGE, 'server/index.mjs'));
copyFileSync(path.join(HERE, 'LICENSE'), path.join(STAGE, 'LICENSE'));
copyFileSync(file + '.LEGAL.txt', path.join(STAGE, 'server/index.mjs.LEGAL.txt'));
execFileSync('rsvg-convert', ['-w', '512', '-h', '512', '-o', path.join(STAGE, 'icon.png'), path.resolve(HERE, '../web/assets/favicon.svg')]);
const manifest = {
  manifest_version: '0.3',
  name: 'arien',
  display_name: 'ARIEN Solar',
  version: pkg.version,
  description: 'Solar (PV) forecasts, yearly yield, savings and battery sizing from ARIEN\'s physics-based digital twin.',
  long_description: 'Ask Claude how much a roof will generate this week or this year, when to run appliances on solar, whether a battery is worth it, and how ARIEN\'s models compare. Runs the same model code as the ARIEN digital twin. Weather from Open-Meteo.com (CC BY 4.0). Estimates, not financial advice.',
  author: { name: 'ARIEN (Madara Premawardhana)', url: 'https://madarapremawardhana.github.io/arien-twin/web/' },
  homepage: 'https://madarapremawardhana.github.io/arien-twin/web/',
  documentation: 'https://madarapremawardhana.github.io/arien-twin/web/ai/',
  repository: { type: 'git', url: 'https://github.com/MadaraPremawardhana/arien-twin' },
  license: 'MIT',
  icon: 'icon.png',
  server: { type: 'node', entry_point: 'server/index.mjs',
    mcp_config: { command: 'node', args: ['${__dirname}/server/index.mjs'], env: { OPEN_METEO_API_KEY: '${user_config.open_meteo_api_key}' } } },
  tools: [
    { name: 'arien_find_location', description: 'Place name to coordinates' },
    { name: 'arien_solar_forecast', description: '7-day solar forecast with the best times to use power' },
    { name: 'arien_annual_yield', description: 'Yearly and monthly generation, savings, payback and CO2' },
    { name: 'arien_compare_models', description: 'All ARIEN models side by side with measured accuracy' },
    { name: 'arien_size_battery_and_inverter', description: 'Battery and inverter sizing with UK grid rules' },
    { name: 'arien_model_info', description: 'Models, panel library and assumptions' }
  ],
  prompts: [{ name: 'solar_site_report', description: 'A homeowner-friendly solar report for a site', arguments: ['place', 'kwp'], text: 'Use the ARIEN tools to write a short solar report for a ${arguments.kwp} kWp system at ${arguments.place}.' }],
  keywords: ['solar', 'pv', 'forecast', 'energy', 'digital twin', 'battery'],
  compatibility: { claude_desktop: '>=0.10.0', platforms: ['darwin', 'win32', 'linux'], runtimes: { node: '>=20.10.0' } },
  user_config: {
    open_meteo_api_key: { type: 'string', title: 'Open-Meteo API key (optional)', sensitive: true, required: false,
      description: 'Only for commercial use: Open-Meteo\'s free API is for non-commercial use. Leave empty for personal or research use.' }
  }
};
writeFileSync(path.join(STAGE, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
const mcpb = path.join(HERE, 'node_modules/.bin/mcpb');
execFileSync(mcpb, ['validate', path.join(STAGE, 'manifest.json')], { stdio: 'inherit' });
execFileSync(mcpb, ['pack', STAGE, path.join(OUT, 'arien.mcpb')], { stdio: 'inherit' });

const kb = (f) => Math.round(statSync(f).size / 1024) + ' KB';
console.log(`built web/ai/arien-mcp.mjs (${kb(file)}) and web/ai/arien.mcpb (${kb(path.join(OUT, 'arien.mcpb'))}), twin models ${twin}`);
