#!/usr/bin/env node
import { loadStore, VERSION } from '../src/store.mjs';
import { startBridge } from '../src/server.mjs';
import { spawn } from 'node:child_process';

export function openBrowser(url) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => process.stderr.write('无法自动打开浏览器，请使用控制台入口。\n')); child.unref();
}
async function main() {
  const command = process.argv[2] || 'help'; const store = await loadStore();
  const origin = `http://127.0.0.1:${store.state.port}`;
  const admin = async (path, body) => {
    const res = await fetch(`${origin}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${store.state.managementKey}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(45_000) });
    const data = await res.json(); if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`); return data;
  };
  switch (command) {
    case 'serve': {
      const app = await startBridge({ store });
      console.log(`ZCode ChatGPT Bridge ${VERSION} listening on ${app.origin}`);
      for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, async () => { await app.close(); process.exit(0); });
      break;
    }
    case 'open': openBrowser(`${origin}/#manage=${store.state.managementKey}`); break;
    case 'login': {
      if (process.argv.includes('--consent')) { store.state.consentBackground = true; await store.save(); }
      const accountArg = process.argv.slice(3).find((a) => !a.startsWith('--'));
      const { url } = await admin('/api/login', { accountId: accountArg }); openBrowser(url);
      console.log('已打开 ChatGPT 官方授权页。完成后返回桥接控制台。'); break;
    }
    case 'status': console.log(JSON.stringify(await admin('/api/status'), null, 2)); break;
    case 'models': console.log(JSON.stringify(await admin('/api/models?refresh=1'), null, 2)); break;
    case 'logout': console.log(JSON.stringify(await admin('/api/logout', {}))); break;
    case 'doctor': {
      const report = { version: VERSION, node: process.version, platform: process.platform, localService: false, signedIn: false, modelCatalog: false };
      try { const status = await admin('/api/status'); report.localService = true; report.consentBackground = status.consentBackground === true; report.signedIn = status.accounts.some(a => a.active && a.connected); if (report.signedIn) { const { models } = await admin('/api/models?refresh=1'); report.modelCatalog = models.length > 0; report.modelCount = models.length; } }
      catch (e) { report.message = e.message; }
      console.log(JSON.stringify(report, null, 2)); if (!report.localService || !report.signedIn || !report.modelCatalog) process.exitCode = 1; break;
    }
    default: console.log('ZCode ChatGPT Bridge\n\nserve    启动本地服务\nopen     打开中文控制台\nlogin    浏览器授权（可附账号 ID 重新授权；--consent 预先同意后台请求）\nlogout   退出当前账号\nstatus   查看状态\nmodels   刷新模型目录\ndoctor   检查服务、授权、模型目录\n\nWindows: node scripts/install-win.mjs  /  node scripts/uninstall-win.mjs\nmacOS:   node scripts/install.mjs      /  node scripts/uninstall.mjs');
  }
}
main().catch(e => { console.error(e.code === 'EADDRINUSE' ? '端口已被占用。已有桥接服务时请运行 open；其他程序占用时请修改 data/state.json 的 port 并重新安装服务。' : e.message); process.exitCode = 1; });
