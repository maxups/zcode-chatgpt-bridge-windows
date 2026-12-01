#!/usr/bin/env node
// Windows installer: copies the bridge to %LOCALAPPDATA%, registers a per-user
// logon task (no admin, /RL LIMITED), and backs up state before changes.
// Never touches ZCode provider config, chats, or the macOS install.
import { access, cp, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPaths, newManifest, runPowerShell, taskRegisterScript, taskUnregisterScript, taskStateScript, TASK_NAME } from './win-install-lib.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const dryRun = flag('--dry-run');
const noTask = flag('--no-task');
const registerPlugin = flag('--register-plugin');
const taskName = value('--task-name') || TASK_NAME;

if (process.platform !== 'win32') {
  console.error('install-win.mjs is for Windows. On macOS use scripts/install.mjs.');
  process.exit(1);
}

const source = fileURLToPath(new URL('../', import.meta.url));
const paths = installPaths();
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const previousApp = join(paths.root, `app-previous-${stamp}`);
const staged = join(paths.root, `app-staged-${stamp}`);
const statePath = join(paths.data, 'state.json');
const stateBackup = join(paths.backups, `state-${stamp}.json`);
const manifestPath = join(paths.root, 'install-manifest.json');

for (const dep of ['jose', 'undici']) {
  try { await access(join(source, 'node_modules', dep, 'package.json')); }
  catch { console.error(`Missing dependency node_modules/${dep}. Run: npm install --omit=dev --ignore-scripts`); process.exit(1); }
}
if (dryRun) {
  console.log(JSON.stringify({ dryRun: true, source, paths, taskName, createTask: !noTask, registerTask: taskRegisterScript({ nodeExe: process.execPath, appDir: paths.app, taskName }) }, null, 2));
  process.exit(0);
}

const actions = [];
const backups = [];
let movedPrevious = false;
let taskCreated = false;
async function rollback() {
  if (taskCreated) runPowerShell(taskUnregisterScript(taskName));
  await rm(paths.app, { recursive: true, force: true }).catch(() => {});
  if (movedPrevious) await rename(previousApp, paths.app).catch(() => {});
  if (backups.includes(stateBackup)) await copyFile(stateBackup, statePath).catch(() => {});
  await rm(staged, { recursive: true, force: true }).catch(() => {});
  console.error('Installation rolled back.');
}

try {
  await mkdir(paths.root, { recursive: true });
  await mkdir(paths.backups, { recursive: true });
  await mkdir(paths.logs, { recursive: true });
  if (await exists(statePath)) {
    await copyFile(statePath, stateBackup);
    backups.push(stateBackup); actions.push(`backup state -> ${stateBackup}`);
  }
  if (await exists(paths.app)) {
    await rename(paths.app, previousApp); movedPrevious = true; actions.push(`previous app -> ${previousApp}`);
  }
  const skip = new Set(['.git', 'data', 'backups', 'coverage', 'audit', 'test']);
  await cp(source, staged, {
    recursive: true,
    filter: (src) => !skip.has(relative(source, src).split(/[\\/]/)[0]),
  });
  await rename(staged, paths.app);
  actions.push(`app installed -> ${paths.app}`);
  if (!noTask) {
    // Updating an existing installation reuses its task: re-registering a task
    // created by another installer context can be denied without elevation.
    const exists = runPowerShell(taskStateScript(taskName)).status === 0;
    if (exists) {
      actions.push(`logon task already present -> ${taskName} (kept)`);
    } else {
      const result = runPowerShell(taskRegisterScript({ nodeExe: process.execPath, appDir: paths.app, taskName }));
      if (result.status !== 0) throw new Error(`Register-ScheduledTask failed: ${result.stderr || result.stdout || result.error?.message || result.status} (per-user Interactive/Limited task must not need admin)`);
      taskCreated = true; actions.push(`logon task created -> ${taskName} (Interactive, Limited)`);
    }
  }
  await writeFile(manifestPath, JSON.stringify(newManifest({ version: '0.1.1', taskName, paths, backups, actions }), null, 2) + '\n');
  if (registerPlugin) {
    const cli = process.env.ZCODE_CLI_PATH || join(process.env.ProgramFiles || 'C:\\Program Files', 'ZCode', 'resources', 'glm', 'zcode.cjs');
    const run = (cliArgs) => spawnSync(process.execPath, [cli, ...cliArgs], { encoding: 'utf8', windowsHide: true });
    try {
      await access(cli);
      const add = run(['plugins', 'marketplace', 'add', join(paths.app, 'marketplace'), '--scope', 'user']);
      const install = add.status === 0 ? run(['plugins', 'install', 'chatgpt-bridge@zcode-chatgpt-bridge-marketplace', '--scope', 'user']) : add;
      if (install.status !== 0) throw new Error((install.stderr || install.stdout || '').trim() || 'plugin registration failed');
      actions.push('ZCode plugin registered (user scope)');
    } catch (error) {
      console.warn(`Plugin registration skipped/failed: ${error.message}. Install it later from ${join(paths.app, 'marketplace')}.`);
    }
  }
  console.log(JSON.stringify({ ok: true, paths, taskName, manifestPath, actions }, null, 2));
  console.log(`\nNext steps:\n  node "${join(paths.app, 'bin', 'bridge.mjs')}" open\n  Then log in with ChatGPT in the browser, complete the consent checkbox, and add the provider in ZCode (OpenAI Responses).`);
  console.log(`\nUninstall:\n  node "${join(paths.app, 'scripts', 'uninstall-win.mjs')}"`);
} catch (error) {
  console.error(`Installation failed: ${error.message}`);
  await rollback();
  process.exit(1);
}

async function exists(path) { try { await access(path); return true; } catch { return false; } }