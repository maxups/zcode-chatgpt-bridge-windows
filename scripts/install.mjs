import { cp, mkdir, writeFile, access, rm } from 'node:fs/promises';
import { spawnSync, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadStore } from '../src/store.mjs';

if (process.platform !== 'darwin') throw new Error('一键安装器适用于 macOS。其他平台可运行 npm start 手动启动。');
const source = fileURLToPath(new URL('../', import.meta.url));
const root = join(homedir(), 'Library', 'Application Support', 'ZCode ChatGPT Bridge');
const target = join(root, 'app'); const staged = join(root, 'app-staged');
const launchFile = join(homedir(), 'Library', 'LaunchAgents', 'local.zcode.chatgpt-bridge.plist');
const label = 'local.zcode.chatgpt-bridge'; const domain = `gui/${process.getuid()}`;
const xml = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const run = args => spawnSync('/bin/launchctl', args, { encoding: 'utf8' });
await access(join(source, 'node_modules', 'undici', 'package.json'));
await mkdir(root, { recursive: true, mode: 0o700 });
await mkdir(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
await mkdir(join(root, 'logs'), { recursive: true, mode: 0o700 });
// Stage a complete copy before stopping an existing installation.
if (resolve(source) !== resolve(target)) {
  await rm(staged, { recursive: true, force: true });
  await cp(source, staged, { recursive: true, filter: src => !['dist', '.git', 'test', 'verification'].includes(src.slice(source.length).split('/')[0]) });
}
run(['bootout', `${domain}/${label}`]);
// launchd can retain a terminating job briefly after bootout returns.
for (let i=0; i<40; i++) {
  if (run(['print', `${domain}/${label}`]).status !== 0) break;
  await new Promise(r => setTimeout(r, 150));
}
if (resolve(source) !== resolve(target)) {
  const { rename } = await import('node:fs/promises');
  const old = join(root, 'app-previous'); await rm(old, { recursive: true, force: true });
  try { await rename(target, old); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  try { await rename(staged, target); } catch (e) { try { await rename(old, target); } catch {} throw e; }
}
const env = { PATH: `${process.execPath.slice(0, process.execPath.lastIndexOf('/'))}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin` };
for (const name of ['ZCODE_BRIDGE_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']) if (process.env[name]) env[name] = process.env[name];
const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(join(target, 'bin', 'bridge.mjs'))}</string><string>serve</string></array><key>WorkingDirectory</key><string>${xml(target)}</string><key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k,v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')}</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>10</integer><key>StandardOutPath</key><string>${xml(join(root, 'logs', 'service.log'))}</string><key>StandardErrorPath</key><string>${xml(join(root, 'logs', 'error.log'))}</string></dict></plist>\n`;
await writeFile(launchFile, plist, { mode: 0o600 });
let started = run(['bootstrap', domain, launchFile]);
for (let i=0; started.status !== 0 && i<5; i++) {
  await new Promise(r => setTimeout(r, 400));
  started = run(['bootstrap', domain, launchFile]);
}
if (started.status !== 0) throw new Error(`服务注册失败：${started.stderr.trim()}。可运行 node bin/bridge.mjs serve 手动启动。`);
const store = await loadStore(); const origin = `http://127.0.0.1:${store.state.port}`;
let ready = false;
for (let i=0; i<30; i++) {
  try { const r = await fetch(`${origin}/api/status`, { headers: { authorization: `Bearer ${store.state.managementKey}` }, signal: AbortSignal.timeout(1000) }); if (r.ok) { ready = true; break; } } catch {}
  await new Promise(r => setTimeout(r, 300));
}
if (!ready) throw new Error('安装文件已写入，但服务尚未就绪。请查看 Library/Application Support/ZCode ChatGPT Bridge/logs。');
const zcodeCli = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs';
try {
  await access(zcodeCli);
  const cli = args => spawnSync(process.execPath, [zcodeCli, ...args], { encoding: 'utf8', timeout: 30_000 });
  const market = 'zcode-chatgpt-bridge-marketplace';
  let result = cli(['plugins', 'marketplace', 'add', join(target, 'marketplace'), '--scope', 'user']);
  if (result.status !== 0) result = cli(['plugins', 'marketplace', 'update', market]);
  if (result.status === 0) {
    result = cli(['plugins', 'install', `chatgpt-bridge@${market}`, '--scope', 'user']);
    if (result.status !== 0) result = cli(['plugins', 'update', `chatgpt-bridge@${market}`, '--scope', 'user']);
  }
  console.log(result.status === 0 ? 'ZCode 管理插件已安装并启用。' : '桥接服务已安装；管理插件请在 ZCode 中从本地 marketplace 目录安装。');
} catch { console.log('桥接服务已安装；管理插件可在 ZCode 中从本地 marketplace 目录安装。'); }
console.log(`安装完成。插件市场目录：${join(target, 'marketplace')}`);
console.log('已打开控制台，请完成 ChatGPT 授权，然后按控制页信息配置 ZCode。');
const child = spawn(process.execPath, [join(target, 'bin', 'bridge.mjs'), 'open'], { stdio: 'ignore', detached: true }); child.unref();
