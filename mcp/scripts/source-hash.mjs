// Short hash of the code the server runs (mcp/src and the twin's model files). build.mjs stamps it into every
// bundle and /healthz reports it, so CI can tell when the online server runs this commit's code.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const MCP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function sourceHash() {
  const files = [...readdirSync(path.join(MCP, 'src')).filter(f => f.endsWith('.js')).sort().map(f => path.join(MCP, 'src', f)),
    ...['physics.js', 'weather.js', 'panels.js', 'snn.js', 'finance.js', 'snn-model.json', 'model-benchmark.json'].map(f => path.join(MCP, '..', 'src', f))];
  const h = createHash('sha1'); for (const f of files) h.update(readFileSync(f)); return h.digest('hex').slice(0, 10);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(sourceHash());
