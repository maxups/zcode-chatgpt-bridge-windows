import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCALES, PROVIDER_NAME, errorMessage, normalizeLocale, t } from '../src/i18n.mjs';
import { UI, UI_LOCALES, uiT } from '../public/i18n.js';
import { loadStore } from '../src/store.mjs';
import { startBridge } from '../src/server.mjs';
import { withBridgeProvider } from '../src/zcode-config.mjs';

const CODES = ['account_changed', 'account_mismatch', 'account_not_found', 'background_consent_required',
  'body_too_large', 'catalog_invalid', 'client_not_allowed', 'consent_required', 'forced_tool_ambiguous',
  'history_expired', 'history_too_large', 'identity_invalid', 'input_required', 'invalid_host',
  'invalid_json', 'invalid_origin', 'invalid_request', 'invalid_tools', 'item_reference_unsupported',
  'json_required', 'login_required', 'models_required', 'namespace_collision', 'not_found',
  'oauth_client_invalid', 'oauth_denied', 'oauth_state_invalid', 'oauth_tokens_missing', 'plan_scope_missing',
  'refresh_invalid', 'response_failed', 'response_invalid', 'responses_required', 'signing_out', 'sse_expected',
  'sse_frame_too_large', 'sse_invalid_json', 'sse_truncated', 'stream_interrupted', 'too_many_requests',
  'unauthorized', 'unsupported_tool', 'zcode_config_busy', 'zcode_config_changed', 'zcode_config_missing',
  'zcode_config_unsupported', 'subscription_sharing_usage_limit_exceeded'];

test('UI dictionaries have identical keys and Russian is the default', () => {
  const base = Object.keys(UI.ru).sort();
  assert.ok(base.length > 40);
  for (const locale of UI_LOCALES) assert.deepEqual(Object.keys(UI[locale]).sort(), base, `${locale} keys differ`);
  assert.match(UI.ru['account.consent'], /ChatGPT/);
  assert.match(UI.en['account.consent'], /ChatGPT/);
  assert.match(UI.zh['account.consent'], /ChatGPT/);
  assert.match(UI.ru['account.consent'], /фоновые запросы/);
  assert.match(UI.en['account.consent'], /background requests/);
  assert.match(UI.zh['account.consent'], /后台请求/);
  assert.equal(uiT('fr', 'account.title'), UI.ru['account.title']);
  assert.equal(uiT('ru', 'notice.consentOff', { count: 3 }), UI.ru['notice.consentOff'].replace('{count}', '3'));
});

test('every BridgeError code has a message in all three locales', () => {
  for (const code of CODES) {
    for (const locale of LOCALES) {
      const message = errorMessage(locale, code);
      assert.ok(message.length > 5, `${locale}/${code} too short`);
      assert.notEqual(message, `err.${code}`, `${locale}/${code} missing`);
    }
  }
  assert.match(errorMessage('ru', 'client_not_allowed'), /ZCode/);
  assert.match(errorMessage('en', 'background_consent_required'), /consent/i);
  assert.match(errorMessage('zh', 'subscription_sharing_usage_limit_exceeded'), /限制|额度/);
});

test('provider name is the localized constant and is written into provider config', () => {
  assert.equal(PROVIDER_NAME, 'ChatGPT — подписка');
  const original = { schemaVersion: 1, config: { providerOrder: [], providerConfigRules: { providerRules: [] }, modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] } } };
  const next = withBridgeProvider(original, { baseUrl: 'http://127.0.0.1:19781/v1', apiKey: 'k', models: [{ id: 'gpt-5-codex' }] });
  assert.equal(next.config.providerConfigRules.providerRules[0].providerName, PROVIDER_NAME);
  assert.equal(next.config.providerConfigRules.providerRules[0].config.personalModelIds[0], 'gpt-5-codex');
});

test('locale persists through the server and localizes error envelopes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-i18n-'));
  const store = await loadStore(dir);
  store.state.consentBackground = true;
  store.state.clientBinding = { mode: 'off', allow: [] };
  store.state.accounts.a = { clientId: 'c', subject: 'u', accessToken: 'a', refreshToken: 'r', scopes: ['openid'], expiresAt: Date.now() + 3600_000 };
  store.state.activeAccount = 'a';
  const app = await startBridge({ store, network: async () => new Response('{}', { status: 200 }), port: 0 });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const auth = { authorization: `Bearer ${store.state.managementKey}`, 'content-type': 'application/json' };

  assert.equal((await (await fetch(`${app.origin}/api/status`, { headers: auth })).json()).locale, 'ru');
  const set = await fetch(`${app.origin}/api/locale`, { method: 'POST', headers: auth, body: JSON.stringify({ locale: 'en' }) });
  assert.equal((await set.json()).locale, 'en');
  assert.equal((await (await fetch(`${app.origin}/api/status`, { headers: auth })).json()).locale, 'en');
  assert.equal((await loadStore(dir)).state.locale, 'en');

  store.state.consentBackground = false;
  const call = () => fetch(`${app.origin}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${store.state.localApiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', input: 'x', stream: false }) });
  const en = await call();
  assert.equal(en.status, 403);
  assert.match((await en.json()).error.message, /Background requests/);
  await fetch(`${app.origin}/api/locale`, { method: 'POST', headers: auth, body: JSON.stringify({ locale: 'zh' }) });
  const zh = await call();
  assert.match((await zh.json()).error.message, /后台请求/);
  await fetch(`${app.origin}/api/locale`, { method: 'POST', headers: auth, body: JSON.stringify({ locale: 'ru' }) });
  const ru = await call();
  assert.match((await ru.json()).error.message, /Фоновые запросы/);
});

test('invalid locale falls back to Russian without breaking the API', async (t) => {
  assert.equal(normalizeLocale('de'), 'ru');
  assert.equal(normalizeLocale(undefined), 'ru');
  const dir = await mkdtemp(join(tmpdir(), 'bridge-i18n2-'));
  const store = await loadStore(dir);
  store.state.clientBinding = { mode: 'off', allow: [] };
  store.state.consentBackground = true;
  store.state.accounts.a = { clientId: 'c', subject: 'u', accessToken: 'a', refreshToken: 'r', scopes: ['openid'], expiresAt: Date.now() + 3600_000 };
  store.state.activeAccount = 'a';
  const app = await startBridge({ store, network: async () => new Response('{}', { status: 200 }), port: 0 });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const res = await fetch(`${app.origin}/api/locale`, { method: 'POST', headers: { authorization: `Bearer ${store.state.managementKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ locale: 'de' }) });
  assert.equal((await res.json()).locale, 'ru');
});

test('console assets expose the three-locale switcher and localized CLI help', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="locale"/);
  assert.match(html, /value="ru"/);
  assert.match(html, /value="en"/);
  assert.match(html, /value="zh"/);
  assert.match(html, /data-i18n="account\.consent"/);
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /from '\/i18n\.js'/);
  assert.equal(UI_LOCALES.join(','), 'ru,en,zh');
  assert.match(t('ru', 'cli.help'), /запустить/);
  assert.match(t('en', 'cli.help'), /start the local service/);
  assert.match(t('zh', 'cli.help'), /启动本地服务/);
});