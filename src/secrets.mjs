// Windows DPAPI (CurrentUser) helpers. Secrets travel over stdin, never argv,
// and are never logged. Non-Windows platforms keep the upstream plaintext
// behaviour; Windows fails closed if DPAPI is unavailable.
import { spawnSync } from 'node:child_process';

export const DPAPI_PREFIX = 'dpapi:v1:';

export function dpapiAvailable() {
  return process.platform === 'win32';
}

export function dpapiProtect(buffer) {
  return DPAPI_PREFIX + dpapiRun('Protect', buffer).toString('base64');
}

export function dpapiUnprotect(sealed) {
  if (typeof sealed !== 'string' || !sealed.startsWith(DPAPI_PREFIX))
    throw new Error('DPAPI sealed value expected.');
  return dpapiRun('Unprotect', Buffer.from(sealed.slice(DPAPI_PREFIX.length), 'base64'));
}

function dpapiRun(mode, buffer) {
  if (!dpapiAvailable()) throw Object.assign(new Error('DPAPI is Windows-only.'), { code: 'DPAPI_UNAVAILABLE' });
  const script = `Add-Type -AssemblyName System.Security;
$in=[Console]::In.ReadToEnd().Trim();
$b=[Convert]::FromBase64String($in);
$out=[Security.Cryptography.ProtectedData]::${mode}($b,$null,'CurrentUser');
[Convert]::ToBase64String($out)`;
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: buffer.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 20_000,
  });
  if (result.error || result.status !== 0) {
    const reason = result.error?.code || String(result.stderr ?? '').trim().slice(0, 160) || `exit ${result.status}`;
    throw Object.assign(new Error(`Windows DPAPI ${mode.toLowerCase()} failed: ${reason}`), { code: 'DPAPI_UNAVAILABLE' });
  }
  const out = String(result.stdout ?? '').trim();
  if (!out) throw Object.assign(new Error(`Windows DPAPI ${mode.toLowerCase()} returned no data.`), { code: 'DPAPI_UNAVAILABLE' });
  return Buffer.from(out, 'base64');
}