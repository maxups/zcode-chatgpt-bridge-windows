import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const result = spawnSync('python3', ['scripts/package.py'], { cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'inherit' });
process.exit(result.status ?? 1);
