import { mkdir, readFile, writeFile, rename, chmod, lstat } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dpapiAvailable, dpapiProtect, dpapiUnprotect, DPAPI_PREFIX } from './secrets.mjs';
import { DEFAULT_LOCALE, normalizeLocale } from './i18n.mjs';

export const VERSION = '0.1.1';
export const DEFAULT_PORT = 19781;
/** Windows: %LOCALAPPDATA%; macOS: upstream Library path; env override wins. */
export function defaultDataDir() {
  if (process.env.ZCODE_BRIDGE_DATA_DIR) return process.env.ZCODE_BRIDGE_DATA_DIR;
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, 'ZCode ChatGPT Bridge', 'data');
  }
  return join(homedir(), 'Library', 'Application Support', 'ZCode ChatGPT Bridge', 'data');
}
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
/** Moves OAuth credentials and local keys into one DPAPI blob (Windows only). */
function sealState(state) {
  const snapshot = structuredClone(state);
  if (!dpapiAvailable()) return snapshot;
  const secrets = { managementKey: snapshot.managementKey, localApiKey: snapshot.localApiKey, accounts: {} };
  let any = Boolean(secrets.managementKey || secrets.localApiKey);
  for (const [id, a] of Object.entries(snapshot.accounts || {})) {
    const s = { accessToken: a?.accessToken, refreshToken: a?.refreshToken, idToken: a?.idToken };
    secrets.accounts[id] = s;
    if (s.accessToken || s.refreshToken || s.idToken) any = true;
    if (a) { delete a.accessToken; delete a.refreshToken; delete a.idToken; }
  }
  if (!any) return snapshot;
  snapshot.secrets = dpapiProtect(Buffer.from(JSON.stringify(secrets), 'utf8'));
  delete snapshot.managementKey;
  delete snapshot.localApiKey;
  return snapshot;
}
/** Restores the in-memory shape (plaintext) from a DPAPI-sealed document. */
function openState(persisted) {
  const state = structuredClone(persisted);
  if (typeof state.secrets === 'string') {
    if (!state.secrets.startsWith(DPAPI_PREFIX))
      throw new Error('Unsupported sealed state format; restore state.json from backup.');
    const secrets = JSON.parse(dpapiUnprotect(state.secrets).toString('utf8'));
    state.managementKey = secrets.managementKey;
    state.localApiKey = secrets.localApiKey;
    for (const [id, sec] of Object.entries(secrets.accounts || {})) {
      const account = state.accounts?.[id];
      if (account) Object.assign(account, sec);
    }
    delete state.secrets;
  }
  return state;
}
function needsSealing(persisted) {
  if (!dpapiAvailable() || !persisted || persisted.secrets) return false;
  if (persisted.managementKey || persisted.localApiKey) return true;
  return Object.values(persisted.accounts || {}).some((a) => a && (a.accessToken || a.refreshToken || a.idToken));
}
export async function loadStore(dir = defaultDataDir()) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await lstat(dir)).isSymbolicLink()) throw new Error('数据目录不能为符号链接。');
  try { await chmod(dir, 0o700); } catch { /* Windows: chmod is a no-op; DPAPI protects secrets. */ }
  const path = join(dir, 'state.json');
  const persisted = await readJson(path, null);
  const state = persisted
    ? openState(persisted)
    : { version: 1, hostId: `urn:uuid:${randomUUID()}`, port: DEFAULT_PORT, managementKey: randomBytes(32).toString('hex'), localApiKey: `zb_${randomBytes(32).toString('hex')}`, accounts: {}, activeAccount: null, consentBackground: false, clientBinding: { mode: 'warn', allow: ['ZCode.exe'] }, locale: DEFAULT_LOCALE };
  if (typeof state.consentBackground !== 'boolean') state.consentBackground = false;
  state.locale = normalizeLocale(state.locale);
  if (!state.clientBinding || typeof state.clientBinding !== 'object')
    state.clientBinding = { mode: 'warn', allow: ['ZCode.exe'] };
  if (state.version !== 1 || !state.managementKey || !state.localApiKey || !state.hostId || !state.accounts || !Number.isInteger(state.port) || state.port < 1024 || state.port > 65535) throw new Error('本地配置无效；请保留数据目录并检查 state.json。');
  try { await chmod(path, 0o600); } catch { /* Windows: see DPAPI note above. */ }
  let writes = Promise.resolve();
  const store = {
    dir,
    state,
    save: () => {
      const snapshot = sealState(state);
      writes = writes.catch(() => {}).then(() => atomicJson(path, snapshot));
      return writes;
    },
  };
  // Create the initial document, then migrate a plaintext v0.1.1 file once.
  // No plaintext backup is written: atomicJson replaces state.json only on
  // success, so a failed seal leaves the original untouched instead of copying
  // OAuth credentials into an unencrypted backup file.
  if (!persisted || needsSealing(persisted)) await store.save();
  return store;
}