#!/usr/bin/env node
// Windows uninstaller: backs up state, stops/removes the logon task, removes the
// installed app. ZCode provider config and chats are untouched (provider restore
// is opt-in and always backed up first).
import { access, copyFile, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { installPaths, runPowerShell, taskRegisterScript, taskUnregisterScript, taskStopScript, taskStateScript, TASK_NAME } from './win-install-lib.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const purge = flag('--purge');
const restoreProvider = flag('--restore-provider');
if (process.platform !== 'win32') {
  console.error('uninstall-win.mjs is for Windows. On macOS use scripts/uninstall.mjs.');
  process.exit(1);
}

const paths = installPaths();
let manifest;
try { manifest = JSON.parse(await readFile(join(paths.root, 'install-manifest.json'), 'utf8')); } catch {}
const taskName = value('--task-name') || manifest?.taskName || TASK_NAME;
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const removedApp = join(paths.root, `app-removed-${stamp}`);
const backupDir = join(paths.backups, `uninstall-${stamp}`);
const statePath = join(paths.data, 'state.json');
const actions = [];

await mkdir(backupDir, { recursive: true });
if (await exists(statePath)) {
  await copyFile(statePath, join(backupDir, 'state.json'));
  actions.push(`state backed up -> ${join(backupDir, 'state.json')}`);
}
if (await exists(paths.app)) {
  await rename(paths.app, removedApp);
  actions.push(`app moved -> ${removedApp}`);
}
if (await exists(paths.data)) {
  if (purge) { await rm(paths.data, { recursive: true, force: true }); actions.push('data directory purged'); }
  else actions.push(`data kept -> ${paths.data}`);
}
const end = runPowerShell(taskStopScript(taskName));
actions.push(`task stop -> ${end.status === 0 ? 'ok' : 'skipped'}`);
runPowerShell(taskUnregisterScript(taskName));
const stillThere = runPowerShell(taskStateScript(taskName)).status === 0;
if (stillThere) {
  // Keep the app usable: restore it and recreate the task so the user is not left half-installed.
  if (await exists(removedApp)) await rename(removedApp, paths.app).catch(() => {});
  if (manifest) runPowerShell(taskRegisterScript({ nodeExe: process.execPath, appDir: paths.app, taskName }));
  console.error(`Could not remove scheduled task "${taskName}". Installation restored; rerun as the installing user.`);
  process.exit(1);
}
actions.push(`task deleted -> ${taskName}`);

if (restoreProvider) {
  const latest = await latestProviderBackup(paths);
  if (!latest) console.warn('No ZCode provider backup found; nothing restored.');
  else {
    const target = join(process.env.USERPROFILE || '', '.zcode', 'v2', 'provider_config.json');
    try {
      await copyFile(target, join(backupDir, 'provider_config.before-restore.json'));
    } catch { /* missing target is fine */ }
    await copyFile(latest, target);
    actions.push(`ZCode provider config restored from ${latest} (previous file backed up)`);
  }
}
console.log(JSON.stringify({ ok: true, taskName, removedApp, backupDir, actions }, null, 2));
console.log(`\nZCode plugin (if registered) is left in place; remove it in ZCode Settings → Plugins if desired.`);
if (!purge) console.log(`Data and ChatGPT registration kept at ${paths.data}. Use --purge to remove.`);

async function exists(path) { try { await access(path); return true; } catch { return false; } }
async function latestProviderBackup(paths) {
  const { readdir } = await import('node:fs/promises');
  try {
    const files = (await readdir(join(paths.data, 'backups'))).filter((f) => /^zcode-provider-.*\.json$/.test(f)).sort();
    return files.length ? join(paths.data, 'backups', files.at(-1)) : undefined;
  } catch { return undefined; }
}