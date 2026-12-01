import { mkdir, readFile, writeFile, rename, chmod, lstat } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const VERSION = '0.1.1';
export const DEFAULT_PORT = 19781;
export const defaultDataDir = () => process.env.ZCODE_BRIDGE_DATA_DIR || join(homedir(), 'Library', 'Application Support', 'ZCode ChatGPT Bridge', 'data');
export async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
export async function atomicJson(path, value) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(tmp, path);
  await chmod(path, 0o600);
}
export async function loadStore(dir = defaultDataDir()) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await lstat(dir)).isSymbolicLink()) throw new Error('数据目录不能为符号链接。');
  await chmod(dir, 0o700);
  const path = join(dir, 'state.json');
  let state = await readJson(path, null);
  if (!state) {
    state = { version: 1, hostId: `urn:uuid:${randomUUID()}`, port: DEFAULT_PORT, managementKey: randomBytes(32).toString('hex'), localApiKey: `zb_${randomBytes(32).toString('hex')}`, accounts: {}, activeAccount: null };
    await atomicJson(path, state);
  }
  if (state.version !== 1 || !state.managementKey || !state.localApiKey || !state.hostId || !state.accounts || !Number.isInteger(state.port) || state.port < 1024 || state.port > 65535) throw new Error('本地配置无效；请保留数据目录并检查 state.json。');
  await chmod(path, 0o600);
  let writes = Promise.resolve();
  return { dir, state, save: () => { const snapshot = structuredClone(state); writes = writes.catch(() => {}).then(() => atomicJson(path, snapshot)); return writes; } };
}
