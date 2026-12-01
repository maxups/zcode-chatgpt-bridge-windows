// Best-effort Windows client attribution for the local model API.
// A static provider key is NOT proof that the caller is ZCode: any local process
// that can read provider_config.json could reuse it. On Windows we resolve the
// TCP peer's owning process and compare its executable with an allowlist.
// Limits: requires no admin for own-user connections, but a same-user process
// can still spoof a path; treat this as defense-in-depth, not attestation.
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';

const CACHE_TTL_MS = 60_000;
const cache = new Map();

export function evaluateClientBinding({ clientPath, allow = ['ZCode.exe'], mode = 'warn' } = {}) {
  if (mode === 'off') return { allowed: true, reason: 'binding_off' };
  const names = (Array.isArray(allow) ? allow : []).map((x) => String(x).toLowerCase());
  const allowed = typeof clientPath === 'string' && names.includes(basename(clientPath).toLowerCase());
  if (allowed) return { allowed: true, reason: 'allowlisted' };
  const deny = mode === 'enforce';
  return { allowed: !deny, reason: clientPath ? 'client_not_allowlisted' : 'client_unknown' };
}

/** Resolves the executable of the local TCP peer on Windows (cached per port pair). */
export function lookupClientExecutable({ clientPort, serverPort, platform = process.platform } = {}) {
  if (platform !== 'win32' || !Number.isInteger(clientPort) || !Number.isInteger(serverPort)) return undefined;
  const key = `${serverPort}:${clientPort}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.path;
  const script = `$c = Get-NetTCPConnection -LocalPort ${clientPort} -RemotePort ${serverPort} -ErrorAction SilentlyContinue | Select-Object -First 1;
if ($c) { $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; if ($p) { $p.Path } }`;
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 5_000,
  });
  const value = result.status === 0 ? String(result.stdout ?? '').trim() : '';
  cache.set(key, { path: value || undefined, expires: Date.now() + CACHE_TTL_MS });
  return value || undefined;
}