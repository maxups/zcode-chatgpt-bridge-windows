import { readdir, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
async function walk(dir) { const out = []; for (const e of await readdir(dir, { withFileTypes: true })) { if (['node_modules', 'dist', '.git'].includes(e.name)) continue; const p = join(dir, e.name); if (e.isDirectory()) out.push(...await walk(p)); else out.push(p); } return out; }
let failed = false; for (const path of await walk(root)) {
  if (/\.(mjs|js)$/.test(path)) { const result = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8' }); if (result.status) { console.error(result.stderr); failed = true; } }
  if (path.endsWith('.json')) { try { JSON.parse(await readFile(path, 'utf8')); } catch { console.error(`Invalid JSON: ${path}`); failed = true; } }
}
if (failed) process.exit(1); console.log('JavaScript syntax and JSON checks passed.');
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const manifest = JSON.parse(await readFile(join(root, 'marketplace/plugins/chatgpt-bridge/.zcode-plugin/plugin.json'), 'utf8'));
for (const file of ['marketplace.json', 'marketplace/marketplace.json']) {
  const market = JSON.parse(await readFile(join(root, file), 'utf8'));
  const entry = market.plugins.find(p => p.name === manifest.name);
  if (!entry || entry.version !== pkg.version || manifest.version !== pkg.version || entry.description !== manifest.description) throw new Error(`Version/manifest mismatch: ${file}`);
}
console.log('Root and local marketplace manifests agree with the release version.');
