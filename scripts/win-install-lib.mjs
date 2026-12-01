// Pure helpers for the Windows installer/uninstaller (testable without side effects).
// Task Scheduler uses a per-user, interactive, limited-privilege principal so
// registration works without administrator rights (schtasks /SC ONLOGON does not).
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

export const TASK_NAME = 'ZCode ChatGPT Bridge';

export function installPaths(env = process.env) {
  const base = env.LOCALAPPDATA || join(env.USERPROFILE || '.', 'AppData', 'Local');
  const root = join(base, 'ZCode ChatGPT Bridge');
  return { root, app: join(root, 'app'), data: join(root, 'data'), logs: join(root, 'logs'), backups: join(root, 'backups') };
}

function psQuote(value) { return `'${String(value).replaceAll("'", "''")}'`; }

export function taskRegisterScript({ nodeExe, appDir, taskName = TASK_NAME }) {
  const script = join(appDir, 'bin', 'bridge.mjs');
  return `$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute ${psQuote(nodeExe)} -Argument ${psQuote(`"${script}" serve`)}
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId ("{0}\\{1}" -f $env:USERDOMAIN, $env:USERNAME) -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName ${psQuote(taskName)} -Action $action -Trigger $trigger -Principal $principal -Force | Out-Null`;
}
export function taskUnregisterScript(taskName = TASK_NAME) {
  return `Unregister-ScheduledTask -TaskName ${psQuote(taskName)} -Confirm:$false -ErrorAction SilentlyContinue
exit 0`;
}
export function taskStopScript(taskName = TASK_NAME) {
  return `Stop-ScheduledTask -TaskName ${psQuote(taskName)} -ErrorAction SilentlyContinue
exit 0`;
}
export function taskStateScript(taskName = TASK_NAME) {
  return `$t = Get-ScheduledTask -TaskName ${psQuote(taskName)} -ErrorAction SilentlyContinue
if ($t) { $t.State; exit 0 } else { exit 1 }`;
}

export function runPowerShell(script, { spawn = spawnSync } = {}) {
  const result = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', windowsHide: true });
  return { status: result.status ?? 1, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? ''), error: result.error };
}

/** Manifest persists what was created so rollback/uninstall is deterministic. */
export function newManifest({ version, taskName = TASK_NAME, paths, backups = [], actions = [] }) {
  return { schemaVersion: 1, version, createdAt: new Date().toISOString(), taskName, paths, backups, actions };
}