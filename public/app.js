import { uiT, UI_LOCALES } from '/i18n.js';

const $ = (id) => document.getElementById(id);
const fragment = new URLSearchParams(location.hash.slice(1));
if (fragment.get('manage')) { sessionStorage.setItem('bridgeManagementKey', fragment.get('manage')); history.replaceState(null, '', location.pathname); }
const key = sessionStorage.getItem('bridgeManagementKey');
let setup; let catalogLoaded = false; let activeId; let lastStatus; let locale = 'ru';

function applyLocale(next) {
  locale = UI_LOCALES.includes(next) ? next : 'ru';
  document.documentElement.lang = locale;
  for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = uiT(locale, node.dataset.i18n);
  for (const node of document.querySelectorAll('[data-i18n-html]')) node.innerHTML = uiT(locale, node.dataset.i18nHtml);
  $('locale').value = locale;
  document.title = uiT(locale, 'title');
  if (lastStatus) $('consent').checked = lastStatus.consentBackground === true;
}
function notice(message, error = false) { $('notice').hidden = false; $('notice').textContent = message; $('notice').classList.toggle('error', error); }
async function api(path, body) {
  if (!key) throw new Error(uiT(locale, 'error.noKey'));
  const res = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await res.json();
  if (!res.ok) {
    const error = new Error(data.error?.message || `HTTP ${res.status}`);
    if (data.error?.manage_usage_url) error.manageUsageUrl = data.error.manage_usage_url;
    throw error;
  }
  return data;
}
async function action(button, run) { button.disabled = true; try { await run(); } catch (e) { notice(e.message + (e.manageUsageUrl ? ` · ${e.manageUsageUrl}` : ''), true); } finally { button.disabled = false; } }
async function copy(value) {
  try { await navigator.clipboard.writeText(value); notice(uiT(locale, 'notice.copied')); }
  catch { notice(uiT(locale, 'notice.clipboard'), true); }
}
const USAGE_WINDOW_LABELS = { '5h': 'usage.window5h', '24h': 'usage.window24h', '7d': 'usage.window7d' };
const USAGE_METRICS = [['inputTokens', 'usage.input'], ['cachedTokens', 'usage.cached'], ['outputTokens', 'usage.output'], ['reasoningTokens', 'usage.reasoning']];
function usageNumber(value) { return Number.isFinite(value) ? new Intl.NumberFormat(locale).format(value) : uiT(locale, 'usage.na'); }
function usageMetric(window, key) {
  const total = window.totals?.[key];
  if (!Number.isFinite(total)) return uiT(locale, 'usage.na');
  const measured = window.coverage?.[key];
  const text = usageNumber(total);
  return Number.isInteger(measured) && measured < window.requests ? `${text} · ${uiT(locale, 'usage.coverage', { count: measured, total: window.requests })}` : text;
}
function renderUsage(data) {
  const root = $('usage'); root.replaceChildren();
  for (const window of data.windows) {
    const card = document.createElement('article'); card.className = 'usage-card';
    const head = document.createElement('div'); head.className = 'usage-head';
    const title = document.createElement('h3'); title.textContent = uiT(locale, USAGE_WINDOW_LABELS[window.id] || `usage.window${window.id}`);
    const meta = document.createElement('p'); meta.className = 'usage-meta';
    meta.textContent = `${uiT(locale, 'usage.requests')}: ${window.requests} · ${uiT(locale, 'usage.completed')}: ${window.completed} · ${uiT(locale, 'usage.failed')}: ${window.failed}${window.quotaExceeded ? ` · ${uiT(locale, 'usage.quota')}: ${window.quotaExceeded}` : ''}`;
    head.append(title, meta); card.append(head);
    if (!window.byModel?.length) {
      const empty = document.createElement('p'); empty.className = 'muted'; empty.textContent = uiT(locale, 'usage.empty'); card.append(empty);
    } else {
      const table = document.createElement('table'); table.className = 'usage-table';
      const thead = document.createElement('thead'); const hr = document.createElement('tr');
      for (const label of ['usage.model', 'usage.requests', 'usage.input', 'usage.cached', 'usage.output', 'usage.reasoning']) { const th = document.createElement('th'); th.textContent = uiT(locale, label); hr.append(th); }
      thead.append(hr); table.append(thead);
      const tbody = document.createElement('tbody');
      for (const row of window.byModel) {
        const tr = document.createElement('tr');
        const model = document.createElement('td'); model.textContent = row.model; tr.append(model);
        const requests = document.createElement('td'); requests.textContent = usageNumber(row.requests); tr.append(requests);
        for (const [key] of USAGE_METRICS) { const cell = document.createElement('td'); cell.textContent = usageMetric({ ...row, requests: row.requests }, key); tr.append(cell); }
        tbody.append(tr);
      }
      table.append(tbody); card.append(table);
    }
    root.append(card);
  }
}
async function loadUsage() {
  try { renderUsage(await api('/api/usage')); }
  catch (e) { $('usage').textContent = e.message; }
}
async function models(force = false) {
  const data = await api('/api/models' + (force ? '?refresh=1' : '')); $('models').replaceChildren();
  for (const model of data.models) {
    const card = document.createElement('div'); card.className = 'model'; const text = document.createElement('div');
    const title = document.createElement('strong'); title.textContent = model.name; const code = document.createElement('code'); code.textContent = model.id;
    text.append(title, code); const button = document.createElement('button'); button.className = 'copy'; button.textContent = uiT(locale, 'models.copy'); button.onclick = () => copy(model.id); card.append(text, button); $('models').append(card);
  }
  if (!data.models.length) $('models').textContent = uiT(locale, 'models.none');
  catalogLoaded = true;
}
async function refresh() {
  const status = await api('/api/status'); lastStatus = status;
  const active = status.accounts.find(a => a.active && a.connected);
  if (status.locale !== locale) applyLocale(status.locale);
  $('version').textContent = `v${status.version} / LOCAL EDITION`; $('dot').classList.toggle('live', !!active);
  $('connection').textContent = active ? uiT(locale, 'conn.connected') : status.pendingLogin ? uiT(locale, 'conn.waiting') : uiT(locale, 'conn.ready');
  $('logout').hidden = !active; $('accounts').replaceChildren();
  for (const account of status.accounts) {
    const card = document.createElement('div'); card.className = `account${account.active ? ' selected' : ''}`; const label = document.createElement('div'); label.textContent = account.label;
    const state = account.active ? uiT(locale, 'account.current') : account.connected ? uiT(locale, 'account.saved') : uiT(locale, 'account.relogin');
    const detail = document.createElement('small'); detail.textContent = `${account.id.slice(0, 6)} · ${account.planType ? `ChatGPT ${account.planType} · ` : ''}${state}`; label.append(detail); card.append(label);
    if (!account.active) {
      const b = document.createElement('button'); b.className = 'copy'; b.textContent = account.connected ? uiT(locale, 'account.switch') : uiT(locale, 'account.login');
      b.onclick = () => action(b, async () => { if (account.connected) { await api('/api/select', { accountId: account.id }); catalogLoaded = false; await refresh(); } else await login(account.id); });
      card.append(b);
    }
    $('accounts').append(card);
  }
  if (!status.accounts.length) $('accounts').textContent = uiT(locale, 'account.manage');
  $('consent').checked = status.consentBackground === true;
  $('completed').textContent = status.stats.completed; $('active').textContent = status.activeRequests;
  $('lastResult').textContent = status.stats.lastError || (status.stats.completed ? uiT(locale, 'metrics.ok') : uiT(locale, 'metrics.waiting'));
  if (status.stats.lastRequest) $('lastDetail').textContent = `${status.stats.lastRequest.model} · ${(status.stats.lastRequest.durationMs / 1000).toFixed(1)} s`;
  await loadUsage();
  if (activeId !== active?.id) { catalogLoaded = false; activeId = active?.id; $('models').textContent = uiT(locale, 'models.empty'); }
  if (active && !catalogLoaded) { try { await models(); } catch (e) { catalogLoaded = true; notice(e.message, true); } }
}
async function login(accountId) {
  if (!$('consent').checked) { notice(uiT(locale, 'notice.loginConsent'), true); return; }
  // Open the tab synchronously so popup blockers do not reject the OAuth navigation.
  const tab = window.open('about:blank', '_blank'); if (tab) tab.opener = null;
  try {
    if (lastStatus?.consentBackground !== true) { await api('/api/consent', { background: true }); lastStatus = { ...lastStatus, consentBackground: true }; }
    const { url } = await api('/api/login', { accountId }); if (tab) tab.location.replace(url); else location.assign(url); notice(uiT(locale, 'notice.authorize'));
  }
  catch (e) { tab?.close(); throw e; }
}
$('login').onclick = () => action($('login'), () => login());
$('consent').onchange = async () => {
  try {
    const result = await api('/api/consent', { background: $('consent').checked });
    lastStatus = { ...(lastStatus ?? {}), consentBackground: result.consentBackground };
    if (result.consentBackground) notice(uiT(locale, 'notice.consentOn'));
    else if (result.stoppedBackgroundRequests > 0) notice(uiT(locale, 'notice.consentOff', { count: result.stoppedBackgroundRequests }));
    else notice(uiT(locale, 'notice.consentOffNew'));
  } catch (e) { notice(e.message, true); }
};
$('logout').onclick = () => action($('logout'), async () => {
  const result = await api('/api/logout', {}); catalogLoaded = false;
  notice(result.revoked ? uiT(locale, 'notice.logoutRevoked') : uiT(locale, 'notice.logoutUnconfirmed')); await refresh();
});
$('refresh').onclick = () => action($('refresh'), () => models(true));
$('copyUrl').onclick = () => setup && copy(setup.baseUrl);
$('copyKey').onclick = () => setup && copy(setup.localApiKey);
$('configure').onclick = () => action($('configure'), async () => {
  const r = await api('/api/zcode/configure', {});
  notice(uiT(locale, 'notice.configured', { count: r.modelCount, provider: setup?.providerName ?? 'ChatGPT — подписка' }));
});
$('locale').onchange = async () => {
  const next = $('locale').value; applyLocale(next);
  try { await api('/api/locale', { locale: next }); } catch (e) { notice(e.message, true); }
  await refresh().catch((e) => notice(e.message, true));
};
try {
  setup = await api('/api/setup'); $('baseUrl').textContent = setup.baseUrl;
  applyLocale(setup.locale || localStorage.getItem('bridgeLocale') || 'ru');
  await refresh();
  setInterval(() => refresh().catch((e) => notice(e.message, true)), 4000);
} catch (e) { $('connection').textContent = uiT(locale, 'conn.ready'); notice(e.message, true); }