const $ = id => document.getElementById(id);
const fragment = new URLSearchParams(location.hash.slice(1));
if (fragment.get('manage')) { sessionStorage.setItem('bridgeManagementKey', fragment.get('manage')); history.replaceState(null, '', location.pathname); }
const key = sessionStorage.getItem('bridgeManagementKey'); let setup; let catalogLoaded = false; let activeId; let lastStatus;
function notice(message, error = false) { $('notice').hidden = false; $('notice').textContent = message; $('notice').classList.toggle('error', error); }
async function api(path, body) {
  if (!key) throw new Error('请通过桥接控制台（安装程序或 bridge.mjs open）进入控制页。');
  const res = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await res.json();
  if (!res.ok) {
    const error = new Error(data.error?.message || `连接失败 ${res.status}`);
    if (data.error?.manage_usage_url) error.manageUsageUrl = data.error.manage_usage_url;
    throw error;
  }
  return data;
}
async function action(button, run) { button.disabled = true; try { await run(); } catch (e) { notice(e.message + (e.manageUsageUrl ? ` · 用量管理：${e.manageUsageUrl}` : ''), true); } finally { button.disabled = false; } }
async function copy(value) {
  try { await navigator.clipboard.writeText(value); notice('已复制到剪贴板。'); }
  catch { notice('浏览器未允许剪贴板访问，请检查浏览器权限。', true); }
}
async function models(force = false) {
  const data = await api('/api/models' + (force ? '?refresh=1' : '')); $('models').replaceChildren();
  for (const model of data.models) {
    const card = document.createElement('div'); card.className = 'model'; const text = document.createElement('div');
    const title = document.createElement('strong'); title.textContent = model.name; const code = document.createElement('code'); code.textContent = model.id;
    text.append(title, code); const button = document.createElement('button'); button.className = 'copy'; button.textContent = '复制 ID'; button.onclick = () => copy(model.id); card.append(text, button); $('models').append(card);
  }
  if (!data.models.length) $('models').textContent = '账号未返回可展示的模型，请检查 ChatGPT 应用授权。'; catalogLoaded = true;
}
async function refresh() {
  const status = await api('/api/status'); const active = status.accounts.find(a => a.active && a.connected);
  lastStatus = status; $('consent').checked = status.consentBackground === true;
  $('version').textContent = `v${status.version} / LOCAL EDITION`; $('dot').classList.toggle('live', !!active); $('connection').textContent = active ? 'ChatGPT 已连接' : status.pendingLogin ? '等待浏览器授权' : '本地服务已就绪 · 待登录';
  $('logout').hidden = !active; $('accounts').replaceChildren();
  for (const account of status.accounts) {
    const card = document.createElement('div'); card.className = `account${account.active ? ' selected' : ''}`; const label = document.createElement('div'); label.textContent = account.label;
    const detail = document.createElement('small'); detail.textContent = `${account.id.slice(0, 6)} · ${account.planType ? `ChatGPT ${account.planType} · ` : ''}${account.active ? '当前账号' : account.connected ? '已保存' : '待重新登录'}`; label.append(detail); card.append(label);
    if (!account.active) { const b = document.createElement('button'); b.className = 'copy'; b.textContent = account.connected ? '切换' : '登录'; b.onclick = () => action(b, async () => { if (account.connected) { await api('/api/select', { accountId: account.id }); catalogLoaded = false; await refresh(); } else await login(account.id); }); card.append(b); }
    $('accounts').append(card);
  }
  if (!status.accounts.length) $('accounts').textContent = '尚未登录。连接后可在这里管理账号。';
  $('completed').textContent = status.stats.completed; $('active').textContent = status.activeRequests;
  $('lastResult').textContent = status.stats.lastError || (status.stats.completed ? '推理已完整通过' : '等待首次请求');
  if (status.stats.lastRequest) $('lastDetail').textContent = `${status.stats.lastRequest.model} · ${(status.stats.lastRequest.durationMs / 1000).toFixed(1)} 秒`;
  if (activeId !== active?.id) { catalogLoaded = false; activeId = active?.id; $('models').textContent = '登录后加载账号的模型目录。'; }
  if (active && !catalogLoaded) { try { await models(); } catch (e) { catalogLoaded = true; notice(e.message, true); } }
}
async function login(accountId) {
  if (!$('consent').checked) { notice('请先勾选同意后台请求使用 ChatGPT 套餐，并阅读用量说明。', true); return; }
  // Open the tab synchronously so popup blockers do not reject the OAuth navigation.
  const tab = window.open('about:blank', '_blank'); if (tab) tab.opener = null;
  try {
    if (lastStatus?.consentBackground !== true) { await api('/api/consent', { background: true }); lastStatus = { ...lastStatus, consentBackground: true }; }
    const { url } = await api('/api/login', { accountId }); if (tab) tab.location.replace(url); else location.assign(url); notice('请在新页面完成 OpenAI 授权，再返回此页。');
  }
  catch (e) { tab?.close(); throw e; }
}
$('login').onclick = () => action($('login'), () => login());
$('consent').onchange = async () => {
  try {
    const result = await api('/api/consent', { background: $('consent').checked });
    lastStatus = { ...(lastStatus ?? {}), consentBackground: result.consentBackground };
    notice(result.consentBackground ? '已同意后台请求使用 ChatGPT 套餐。' : `已撤回同意；${result.stoppedBackgroundRequests > 0 ? `已停止 ${result.stoppedBackgroundRequests} 个进行中的后台请求。` : '新的后台请求将被拒绝。'}`, false);
  } catch (e) { notice(e.message, true); }
};
$('logout').onclick = () => action($('logout'), async () => { const result = await api('/api/logout', {}); catalogLoaded = false; notice(result.revoked ? '已退出，远端会话已撤销。' : '已退出本机；远端撤销未确认，可在 ChatGPT 设置中断开应用。'); await refresh(); });
$('refresh').onclick = () => action($('refresh'), () => models(true));
$('copyUrl').onclick = () => setup && copy(setup.baseUrl);
$('copyKey').onclick = () => setup && copy(setup.localApiKey);
$('configure').onclick = () => action($('configure'), async () => { const r = await api('/api/zcode/configure', {}); notice(`已添加到 ZCode，包含 ${r.modelCount} 个模型。请在 ZCode 新建会话并选择“ChatGPT 订阅（本地桥接）”。原配置已备份。`); });
try { setup = await api('/api/setup'); $('baseUrl').textContent = setup.baseUrl; await refresh(); setInterval(() => refresh().catch(e => notice(e.message, true)), 4000); }
catch (e) { $('connection').textContent = '控制页尚未连接'; notice(e.message, true); }
