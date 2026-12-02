import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { loadStore } from '../src/store.mjs';
import { AuthManager } from '../src/auth.mjs';
import { normalizeRequest, HistoryCache, sseEvents } from '../src/adapter.mjs';
import { startBridge } from '../src/server.mjs';
import { Upstream } from '../src/upstream.mjs';
import { UsageLog } from '../src/usage.mjs';
import { request as httpRequest } from 'node:http';
import { withBridgeProvider, configureZCode, PROVIDER_ID } from '../src/zcode-config.mjs';
import { writeFile } from 'node:fs/promises';

async function fixture(t, cleanup = true) {
  const dir = await mkdtemp(join(tmpdir(), 'zcode-bridge-test-')); const store = await loadStore(dir);
  store.state.consentBackground = true;
  if (cleanup) t.after(() => rm(dir, { recursive: true, force: true }));
  return store;
}
const scopes = 'openid resource.invoke chatgpt.tokens.use.direct';
const token = () => ({ access_token: 'fake-access', refresh_token: 'fake-refresh', id_token: 'fake-id', expires_in: 3600, scope: scopes });
function connected(store) { store.state.activeAccount = 'a'; store.state.accounts.a = { clientId: 'issued-client', subject: 'fake-user', accessToken: 'fake-access', refreshToken: 'fake-refresh', scopes: scopes.split(' '), expiresAt: Date.now() + 3600_000 }; }
const frame = value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
const complete = (id = 'resp_1', output = [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '你好', annotations: [] }] }]) => ({ type: 'response.completed', response: { id, object: 'response', model: 'account-model', status: 'completed', output, usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } });
function streamResponse(events) { return new Response(events.map(frame).join(''), { headers: { 'content-type': 'text/event-stream' } }); }

test('store persists stable host identity and owner-only permissions', async t => {
  const store = await fixture(t); const second = await loadStore(store.dir);
  assert.equal(second.state.hostId, store.state.hostId);
  if (process.platform === 'win32') {
    // Windows does not enforce POSIX modes; secrets must be DPAPI-sealed instead.
    const doc = JSON.parse(await readFile(join(store.dir, 'state.json'), 'utf8'));
    assert.ok(String(doc.secrets).startsWith('dpapi:v1:'), 'secrets must be DPAPI-sealed');
    assert.equal(doc.managementKey, undefined); assert.equal(doc.localApiKey, undefined);
  } else {
    assert.equal((await stat(join(store.dir, 'state.json'))).mode & 0o777, 0o600);
    assert.equal((await stat(store.dir)).mode & 0o777, 0o700);
  }
  store.state.port = 19782; const first = store.save(); store.state.port = 19783; await Promise.all([first, store.save()]);
  assert.equal(JSON.parse(await readFile(join(store.dir, 'state.json'))).port, 19783);
});
test('ZCode configuration is additive, idempotent, backed up and keeps the existing default', async t => {
  const store = await fixture(t); const path = join(store.dir, 'zcode.json');
  const original = { schemaVersion: 1, config: { defaultModelSelection: { providerId: 'existing', modelId: 'old-model' }, providerOrder: ['existing'], providerConfigRules: { providerRules: [{ providerId: 'existing', config: { api: { type: 'openai-chat-completions', baseUrl: 'http://example.invalid/v1' } } }] }, modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] } } };
  const connection = { baseUrl: 'http://127.0.0.1:19781/v1', apiKey: 'fake-local-key', models: [{ id: 'account-model', contextWindow: 500000 }] };
  const next = withBridgeProvider(original, connection); assert.deepEqual(next.config.defaultModelSelection, original.config.defaultModelSelection); assert.deepEqual(next.config.providerConfigRules.providerRules[0], original.config.providerConfigRules.providerRules[0]);
  assert.deepEqual(withBridgeProvider(next, connection), next); assert.equal(original.config.providerConfigRules.providerRules.length, 1);
  assert.equal(next.config.modelConfigRules.providerModelRules[0].config.properties.contextWindow, 500000);
  await writeFile(path, JSON.stringify(original)); const result = await configureZCode(store, connection, path);
  assert.equal(result.backupCreated, true); assert.equal(JSON.parse(await readFile(path)).config.providerConfigRules.providerRules[1].providerId, PROVIDER_ID);
  assert.throws(() => withBridgeProvider({ schemaVersion: 2 }, connection), { code: 'zcode_config_unsupported' });
});
test('OAuth uses independent dynamic registration, PKCE, state and plan scopes', async t => {
  const store = await fixture(t); let exchanged;
  const auth = new AuthManager(store, async (_url, init) => { exchanged = Object.fromEntries(init.body); return Response.json(token()); }, { verifyIdentity: async () => ({ sub: 'user-1', email: 'test@example.invalid' }) });
  const url = new URL(auth.begin(undefined, 'http://127.0.0.1:19781'));
  assert.equal(url.searchParams.get('client_id'), 'dynamic_agent_client'); assert.equal(url.searchParams.get('agent_name_hint'), 'ZCode ChatGPT Bridge');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256'); assert.ok(url.searchParams.get('scope').includes('chatgpt.tokens.use.direct'));
  await assert.rejects(auth.callback(new URLSearchParams({ state: 'wrong', code: 'x' })), { code: 'oauth_state_invalid' }); assert.equal(exchanged, undefined);
  const id = await auth.callback(new URLSearchParams({ state: url.searchParams.get('state'), code: 'code', client_id: 'issued-client' }));
  assert.equal(exchanged.client_id, 'issued-client'); assert.equal(exchanged.redirect_uri, 'http://127.0.0.1:19781/auth/callback'); assert.ok(exchanged.code_verifier);
  assert.equal(store.state.activeAccount, id); const returning = new URL(auth.begin(id, 'http://127.0.0.1:19781'));
  assert.equal(returning.searchParams.get('client_id'), 'issued-client'); assert.equal(returning.searchParams.has('agent_name_hint'), false);
});
test('OAuth keeps a newly authorized second account separate', async t => {
  const store = await fixture(t); connected(store);
  const auth = new AuthManager(store, async () => Response.json(token()), { verifyIdentity: async () => ({ sub: 'different-user' }) });
  const u = new URL(auth.begin(undefined, 'http://127.0.0.1:1'));
  await auth.callback(new URLSearchParams({ state: u.searchParams.get('state'), code: 'x', client_id: 'new-client' }));
  assert.equal(Object.keys(store.state.accounts).length, 2); assert.equal(store.state.accounts.a.subject, 'fake-user');
});
test('OAuth denies missing plan scope and missing issued client ID', async t => {
  const store = await fixture(t);
  const auth = new AuthManager(store, async () => Response.json({ ...token(), scope: 'openid' }), { verifyIdentity: async () => ({ sub: 'user' }) });
  let u = new URL(auth.begin(undefined, 'http://127.0.0.1:1'));
  await assert.rejects(auth.callback(new URLSearchParams({ state: u.searchParams.get('state'), code: 'x' })), { code: 'oauth_client_invalid' });
  u = new URL(auth.begin(undefined, 'http://127.0.0.1:1'));
  await assert.rejects(auth.callback(new URLSearchParams({ state: u.searchParams.get('state'), code: 'x', client_id: 'issued' })), { code: 'plan_scope_missing' });
  assert.equal(store.state.activeAccount, null);
});
test('ID token verifies signature, issuer, audience and nonce', async t => {
  const store = await fixture(t); const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const auth = new AuthManager(store, async () => Response.json({ keys: [jwk] }));
  const jwt = await new SignJWT({ nonce: 'nonce' }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer('https://auth.openai.com').setAudience('client').setSubject('user').setExpirationTime('5m').sign(privateKey);
  assert.equal((await auth.identity(jwt, 'client', 'nonce')).sub, 'user');
  await assert.rejects(auth.identity(jwt, 'wrong-client', 'nonce'));
  await assert.rejects(auth.identity(jwt, 'client', 'wrong-nonce'), { code: 'identity_invalid' });
});
test('concurrent refresh is serialized and rotating refresh token is persisted', async t => {
  const store = await fixture(t); connected(store); store.state.accounts.a.expiresAt = 0; let count = 0;
  const auth = new AuthManager(store, async () => { count++; await new Promise(r => setTimeout(r, 15)); return Response.json({ access_token: 'renewed', refresh_token: 'rotated', expires_in: 300 }); });
  assert.deepEqual(await Promise.all([auth.token(), auth.token(), auth.token()]), ['renewed', 'renewed', 'renewed']); assert.equal(count, 1);
  assert.equal((await loadStore(store.dir)).state.accounts.a.refreshToken, 'rotated');
});
test('logout revokes the renewable session and retains client registration', async t => {
  const store = await fixture(t); connected(store); let form;
  const auth = new AuthManager(store, async (_url, init) => { form = Object.fromEntries(init.body); return new Response(null, { status: 200 }); });
  assert.deepEqual(await auth.logout(), { revoked: true }); assert.equal(form.token, 'fake-refresh'); assert.equal(form.client_id, 'issued-client');
  assert.equal(store.state.accounts.a.clientId, 'issued-client'); assert.equal(store.state.accounts.a.accessToken, undefined);
  await assert.rejects(auth.token(), { code: 'login_required' });
});
test('adapter keeps full history and encrypted reasoning, namespaces local tools and removes unsupported fields', () => {
  const input = { model: 'account-model', store: true, stream: false, temperature: 0, max_output_tokens: 1000, previous_response_id: 'old', input: [{ type: 'message', role: 'system', content: 'rules' }, { type: 'function_call', name: 'read_file', call_id: 'call', arguments: '{}' }], tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' }, defer_loading: true }], tool_choice: { type: 'function', name: 'read_file' } };
  const { body, omitted } = normalizeRequest(input, [{ type: 'reasoning', encrypted_content: 'encrypted' }]);
  assert.equal(body.store, false); assert.equal(body.stream, true); assert.equal(body.input[0].encrypted_content, 'encrypted'); assert.equal(body.input[1].role, 'developer'); assert.equal(body.input[2].namespace, 'zcode_bridge');
  assert.equal(body.tools[0].type, 'namespace'); assert.equal(body.tools[0].tools[0].defer_loading, undefined); assert.equal(body.tool_choice, 'required'); assert.equal(body.parallel_tool_calls, false);
  assert.equal(body.temperature, undefined); assert.equal(body.previous_response_id, undefined); assert.ok(omitted.includes('max_output_tokens')); assert.equal(input.store, true);
  assert.throws(() => normalizeRequest({ model: 'm', input: 'x', tools: [{ type: 'tool_search' }] }), { code: 'unsupported_tool' });
});
test('history is account-isolated, bounded and fails explicitly after expiry', () => {
  let now = 100; const history = new HistoryCache({ maxBytes: 300, ttl: 10, clock: () => now });
  history.set('a', 'r', [{ role: 'user', content: 'hi' }], []); assert.equal(history.get('a', 'r').length, 1);
  assert.throws(() => history.get('b', 'r'), { code: 'history_expired' }); now = 111; assert.throws(() => history.get('a', 'r'), { code: 'history_expired' });
});
test('SSE parser handles UTF-8 across byte boundaries and rejects malformed/truncated frames', async () => {
  const bytes = new TextEncoder().encode(frame({ type: 'delta', text: '中文' }));
  const stream = new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(new Uint8Array([b])); c.close(); } });
  const got = []; for await (const e of sseEvents(stream)) got.push(e); assert.equal(got[0].text, '中文');
  await assert.rejects(async () => { for await (const _ of sseEvents(new Response('data: {bad}\n\n').body)) {} }, { code: 'sse_invalid_json' });
  await assert.rejects(async () => { for await (const _ of sseEvents(new Response('data: {}').body)) {} }, { code: 'sse_truncated' });
});
async function serverFixture(t, upstreamFn, { consent = true } = {}) {
  const store = await fixture(t, false); store.state.consentBackground = consent; connected(store); const calls = [];
  const network = async (url, init) => { calls.push({ url, init }); return upstreamFn(url, init, calls.length); };
  const app = await startBridge({ store, network, port: 0 }); t.after(async () => { await app.close(); await rm(store.dir, { recursive: true, force: true }); });
  const request = (path, body, key = store.state.localApiKey, extra = {}) => fetch(`${app.origin}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { app, store, calls, request };
}
test('HTTP service enforces host, origin and separated management/model keys', async t => {
  const { app, store, request } = await serverFixture(t, () => Response.json({}));
  assert.equal((await request('/api/status')).status, 401); assert.equal((await request('/api/status', undefined, store.state.managementKey)).status, 200);
  assert.equal((await request('/api/status', undefined, store.state.managementKey, { origin: 'https://evil.invalid' })).status, 403);
  const hostileHost = await new Promise((resolve, reject) => { const req = httpRequest(`${app.origin}/health`, { headers: { host: 'evil.invalid' } }, res => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end(); });
  assert.equal(hostileHost, 403);
  const status = await (await request('/api/status', undefined, store.state.managementKey)).text(); assert.ok(!status.includes('fake-access')); assert.ok(!status.includes(store.state.localApiKey));
  const page = await fetch(app.origin); assert.equal(page.status, 200); assert.ok(page.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
});
test('Responses streams tool calls, rehydrates continuation and supports nonstream clients', async t => {
  const tool = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', namespace: 'zcode_bridge', arguments: '{}', status: 'completed' };
  const { request, calls, app } = await serverFixture(t, (_url, _init, n) => streamResponse([complete(`resp_${n}`, n === 1 ? [tool] : undefined)]));
  const first = await request('/v1/responses', { model: 'm', input: 'read a file', stream: true, store: true, tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }] });
  assert.equal(first.status, 200); assert.ok((await first.text()).includes('call_1'));
  const second = await request('/v1/responses', { model: 'm', previous_response_id: 'resp_1', input: [{ type: 'function_call_output', call_id: 'call_1', output: 'file content' }], stream: false });
  assert.equal(second.status, 200); assert.equal((await second.json()).status, 'completed');
  const sent = JSON.parse(calls[1].init.body); assert.equal(sent.input.length, 3); assert.equal(sent.input[1].call_id, 'call_1'); assert.equal(sent.store, false); assert.equal(sent.previous_response_id, undefined); assert.equal(app.stats.completed, 2);
});
test('unknown continuation never sends a context-free request upstream', async t => {
  const { request, calls } = await serverFixture(t, () => streamResponse([complete()]));
  const res = await request('/v1/responses', { model: 'm', input: 'continue', previous_response_id: 'missing' }); assert.equal(res.status, 409); assert.equal(calls.length, 0);
});
test('valid official SSE without a Content-Type header is accepted', async t => {
  const bytes = new TextEncoder().encode(frame(complete()));
  const { request } = await serverFixture(t, () => new Response(new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } })));
  const res = await request('/v1/responses', { model: 'm', input: 'hi', stream: false });
  assert.equal(res.status, 200); assert.equal((await res.json()).status, 'completed');
});
test('thin completed envelope is rebuilt from completed message and tool items for history', async t => {
  const item = { type: 'function_call', id: 'fc_thin', call_id: 'thin_call', name: 'probe', arguments: '{"n":17}', namespace: 'zcode_bridge' };
  const { request, calls } = await serverFixture(t, (_url,_init,n) => streamResponse(n === 1 ? [{ type: 'response.output_item.done', output_index: 0, item }, complete('thin_response', [])] : [complete('next')]));
  const first = await (await request('/v1/responses', { model: 'm', input: 'probe', stream: false })).json(); assert.equal(first.output[0].call_id, 'thin_call');
  await (await request('/v1/responses', { model: 'm', input: [{ type: 'function_call_output', call_id: 'thin_call', output: '17' }], previous_response_id: 'thin_response', stream: false })).json();
  assert.equal(JSON.parse(calls[1].init.body).input[1].call_id, 'thin_call');
});
test('truncated or failed streams cannot count as completed inference', async t => {
  const { request, app } = await serverFixture(t, (_url, _init, n) => streamResponse(n === 1 ? [{ type: 'response.output_text.delta', delta: 'partial' }] : [{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }]));
  const first = await request('/v1/responses', { model: 'm', input: 'hi', stream: true }); assert.ok((await first.text()).includes('stream_interrupted'));
  const second = await request('/v1/responses', { model: 'm', input: 'hi', stream: true }); assert.ok((await second.text()).includes('subscription_sharing_usage_limit_exceeded')); assert.equal(app.stats.completed, 0);
});
test('401 refresh is retried once before inference starts', async t => {
  const store = await fixture(t); connected(store); let requests = 0; let refreshes = 0;
  const network = async url => { if (url.includes('/oauth/token')) { refreshes++; return Response.json({ access_token: 'renewed', refresh_token: 'new-refresh', expires_in: 300 }); } requests++; return requests === 1 ? new Response('', { status: 401 }) : Response.json({ models: [] }); };
  const upstream = new Upstream(new AuthManager(store, network), network); await upstream.models(); assert.equal(requests, 2); assert.equal(refreshes, 1);
});
test('client cancellation aborts upstream without counting success', async t => {
  let cancelled; const aborted = new Promise(r => { cancelled = r; });
  const { request, app } = await serverFixture(t, (_url, init) => {
    init.signal.addEventListener('abort', () => cancelled(), { once: true });
    return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(frame({ type: 'response.created' }))); }, cancel() {} }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const response = await request('/v1/responses', { model: 'm', input: 'hi', stream: true }); await response.body.cancel();
  await Promise.race([aborted, new Promise((_, reject) => setTimeout(() => reject(new Error('upstream not cancelled')), 2000))]); assert.equal(app.stats.completed, 0);
});
test('usage.jsonl records actual completed metrics and never prompts or secrets', async t => {
  const response = { type: 'response.completed', response: { id: 'resp_usage', object: 'response', model: 'account-model', status: 'completed', output: [], usage: { input_tokens: 11, input_tokens_details: { cached_tokens: 3 }, output_tokens: 7, output_tokens_details: { reasoning_tokens: 2 } } } };
  const { request, app, store } = await serverFixture(t, () => streamResponse([response]));
  const res = await request('/v1/responses', { model: 'account-model', input: 'TOP_SECRET_PROMPT', stream: true, reasoning: { effort: 'high' } });
  assert.equal(res.status, 200); await res.text();
  await app.flushUsage();
  const raw = await readFile(join(store.dir, 'usage.jsonl'), 'utf8');
  const entry = JSON.parse(raw.trim().split('\n').at(-1));
  assert.equal(entry.inputTokens, 11); assert.equal(entry.cachedTokens, 3); assert.equal(entry.outputTokens, 7); assert.equal(entry.reasoningTokens, 2);
  assert.equal(entry.reasoningEffort, 'high'); assert.equal(entry.mode, 'foreground'); assert.equal(entry.httpStatus, 200); assert.equal(entry.errorCode, undefined);
  assert.ok(!raw.includes('TOP_SECRET_PROMPT')); assert.ok(!raw.includes('fake-access')); assert.ok(!raw.includes('fake-refresh')); assert.ok(!raw.includes(store.state.localApiKey));
  const usage = await (await request('/api/usage', undefined, store.state.managementKey)).json();
  assert.equal(usage.windows.find(w => w.id === '5h').totals.inputTokens, 11);
  assert.equal((await request('/api/usage')).status, 401);
  const background = await request('/v1/responses', { model: 'account-model', input: 'background turn', stream: false });
  assert.equal(background.status, 200); await background.text(); await app.flushUsage();
  const backgroundEntry = JSON.parse((await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').at(-1));
  assert.equal(backgroundEntry.mode, 'background'); assert.equal(backgroundEntry.httpStatus, 200);
});
test('usage metrics absent from response.completed stay absent in JSONL and aggregates', async t => {
  const response = { type: 'response.completed', response: { id: 'resp_partial', object: 'response', model: 'account-model', status: 'completed', output: [], usage: { input_tokens: 5 } } };
  const { request, app, store } = await serverFixture(t, () => streamResponse([response]));
  assert.equal((await request('/v1/responses', { model: 'account-model', input: 'x', stream: false })).status, 200);
  await app.flushUsage();
  const entry = JSON.parse((await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').at(-1));
  assert.equal(entry.inputTokens, 5); assert.equal(entry.outputTokens, undefined); assert.equal(entry.cachedTokens, undefined); assert.equal(entry.reasoningTokens, undefined);
  const window = (await app.usage.summary()).windows.find(w => w.id === '5h');
  assert.equal(window.totals.inputTokens, 5); assert.equal('outputTokens' in window.totals, false);
});
test('HTTP 429 quota and SSE response.failed both surface usage management and are logged', async t => {
  let calls = 0;
  const { request, app, store } = await serverFixture(t, (_url, _init, n) => {
    calls = n;
    if (n === 1) return new Response(JSON.stringify({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }), { status: 429, headers: { 'content-type': 'application/json' } });
    return streamResponse([{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }]);
  });
  const http = await request('/v1/responses', { model: 'm', input: 'x', stream: false });
  assert.equal(http.status, 429); const httpBody = await http.json();
  assert.equal(httpBody.error.code, 'subscription_sharing_usage_limit_exceeded'); assert.equal(httpBody.error.manage_usage_url, 'https://chatgpt.com/settings/usage');
  const stream = await request('/v1/responses', { model: 'm', input: 'x', stream: true });
  const text = await stream.text();
  assert.ok(text.includes('"manage_usage_url":"https://chatgpt.com/settings/usage"')); assert.ok(text.includes('"status":429'));
  await app.flushUsage();
  const entries = (await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(calls, 2); assert.equal(entries.length, 2);
  assert.equal(entries[0].httpStatus, 429); assert.equal(entries[0].errorCode, 'subscription_sharing_usage_limit_exceeded'); assert.equal(entries[0].quotaExceeded, true);
  assert.equal(entries[1].httpStatus, 200); assert.equal(entries[1].errorCode, 'subscription_sharing_usage_limit_exceeded'); assert.equal(entries[1].quotaExceeded, true);
});
test('SSE response.failed quota becomes HTTP 429 for non-stream clients', async t => {
  const { request } = await serverFixture(t, () => streamResponse([{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }]));
  const res = await request('/v1/responses', { model: 'm', input: 'x', stream: false });
  assert.equal(res.status, 429); const body = await res.json();
  assert.equal(body.error.code, 'subscription_sharing_usage_limit_exceeded'); assert.equal(body.error.manage_usage_url, 'https://chatgpt.com/settings/usage');
});
test('fresh bridge state defaults background consent to off', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'zcode-consent-test-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await loadStore(dir);
  assert.equal(store.state.consentBackground, false);
});
test('missing stream is stream=false per Responses API and cannot bypass background consent', async t => {
  const { request, calls, store, app } = await serverFixture(t, () => streamResponse([complete()]), { consent: false });
  const blocked = await request('/v1/responses', { model: 'm', input: 'memory extraction', reasoning: { effort: 'none' } });
  assert.equal(blocked.status, 403); assert.equal((await blocked.json()).error.code, 'background_consent_required');
  assert.equal(calls.length, 0);
  // reasoning=none is not a background signal: a streaming request stays foreground.
  const streamed = await request('/v1/responses', { model: 'm', input: 'main turn', stream: true, reasoning: { effort: 'none' } });
  assert.equal(streamed.status, 200); await streamed.text(); assert.equal(calls.length, 1);
  await app.flushUsage();
  const entries = (await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  // Rejected background requests never reach upstream and consume nothing, so only
  // the allowed streaming turn is recorded.
  assert.equal(entries.length, 1);
  assert.equal(entries[0].mode, 'foreground');
});
test('missing stream collects upstream SSE and returns a completed JSON response', async t => {
  const { request, calls } = await serverFixture(t, () => streamResponse([complete('resp_json')]));
  const res = await request('/v1/responses', { model: 'm', input: 'session title', reasoning: { effort: 'none' } });
  assert.equal(res.status, 200); assert.ok(res.headers.get('content-type').includes('application/json'));
  const body = await res.json(); assert.equal(body.id, 'resp_json'); assert.equal(body.status, 'completed');
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.stream, true); assert.equal(sent.store, false);
});
test('non-streaming response.failed and incomplete become HTTP errors', async t => {
  const { request, app, store } = await serverFixture(t, (_url, _init, n) => streamResponse(n === 1
    ? [{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }]
    : n === 2
      ? [{ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 4, output_tokens: 2 } } }]
      : [complete()]));
  const failed = await request('/v1/responses', { model: 'm', input: 'x' });
  assert.equal(failed.status, 429); assert.equal((await failed.json()).error.code, 'subscription_sharing_usage_limit_exceeded');
  const incomplete = await request('/v1/responses', { model: 'm', input: 'x' });
  assert.equal(incomplete.status, 502); assert.equal((await incomplete.json()).error.code, 'incomplete_max_output_tokens');
  const ok = await request('/v1/responses', { model: 'm', input: 'x' });
  assert.equal(ok.status, 200); assert.equal((await ok.json()).status, 'completed');
  await app.flushUsage();
  const entries = (await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries[0].httpStatus, 429); assert.equal(entries[0].quotaExceeded, true);
  assert.equal(entries[1].httpStatus, 502); assert.equal(entries[1].errorCode, 'incomplete_max_output_tokens');
  assert.equal(entries[1].inputTokens, 4); assert.equal(entries[2].httpStatus, 200);
});
test('upstream timeout is reported as 504 request_timeout', async t => {
  const { request, app, store } = await serverFixture(t, () => { throw new DOMException('timed out', 'TimeoutError'); });
  const res = await request('/v1/responses', { model: 'm', input: 'x' });
  assert.equal(res.status, 504); assert.equal((await res.json()).error.code, 'request_timeout');
  await app.flushUsage();
  const entry = JSON.parse((await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').at(-1));
  assert.equal(entry.httpStatus, 504); assert.equal(entry.errorCode, 'request_timeout');
});
test('usage summary separates 5h, 24h and 7d and never zero-fills missing metrics', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'zcode-usage-test-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const log = new UsageLog(dir); const now = Date.now();
  await log.record({ ts: new Date(now - 6 * 3600_000).toISOString(), model: 'a', inputTokens: 10 });
  await log.record({ ts: new Date(now - 3600_000).toISOString(), model: 'a', inputTokens: 5, outputTokens: 2 });
  await log.record({ ts: new Date(now - 6 * 24 * 3600_000).toISOString(), model: 'b', outputTokens: 9 });
  await log.record({ ts: new Date(now - 8 * 24 * 3600_000).toISOString(), model: 'c', inputTokens: 100 });
  const summary = await log.summary(now);
  const h5 = summary.windows.find(w => w.id === '5h'), h24 = summary.windows.find(w => w.id === '24h'), d7 = summary.windows.find(w => w.id === '7d');
  assert.equal(h5.requests, 1); assert.equal(h5.totals.inputTokens, 5); assert.equal(h5.totals.outputTokens, 2);
  assert.equal(h24.requests, 2); assert.equal(h24.totals.inputTokens, 15); assert.equal(h24.totals.outputTokens, 2); assert.equal(h24.coverage.outputTokens, 1);
  assert.equal(d7.requests, 3); assert.equal(d7.byModel.length, 2); assert.equal(d7.totals.inputTokens, 15); assert.equal(d7.totals.outputTokens, 11);
  assert.equal('cachedTokens' in d7.totals, false); assert.equal(d7.byModel.find(m => m.model === 'b').totals.inputTokens, undefined);
});
test('plugin status exposes authorization without credentials', async t => {
  const { store } = await serverFixture(t, () => Response.json({}));
  const raw = await readFile(join(store.dir, 'plugin-status.json'), 'utf8'); const doc = JSON.parse(raw);
  assert.equal(doc.authorized, true); assert.equal(doc.providerId, PROVIDER_ID); assert.equal(doc.planType, null); assert.equal(doc.usageUrl, 'https://chatgpt.com/settings/usage');
  assert.ok(!raw.includes('fake-access')); assert.ok(!raw.includes('fake-refresh')); assert.ok(!raw.includes(store.state.localApiKey));
});
test('cache diagnostics record hashes and prefix changes without content', async t => {
  const { request, app, store } = await serverFixture(t, () => streamResponse([complete()]));
  const base = { model: 'm', prompt_cache_key: 'sess-diag', prompt_cache_retention: '24h', temperature: 0, instructions: 'STABLE_INSTRUCTIONS', input: [{ role: 'system', content: 'SECRET_SYSTEM' }, { role: 'user', content: 'SECRET_PROMPT_TEXT' }], tools: [{ type: 'function', name: 'read_file', description: 'SECRET_TOOL_DESC', parameters: { type: 'object' } }] };
  await (await request('/v1/responses', base)).text();
  await (await request('/v1/responses', { ...base, input: [...base.input, { role: 'user', content: 'SECOND_SECRET' }] })).text();
  await app.flushUsage();
  const raw = await readFile(join(store.dir, 'usage.jsonl'), 'utf8');
  const entries = raw.trim().split('\n').map(line => JSON.parse(line));
  const a = entries.at(-2), b = entries.at(-1);
  assert.equal(a.rawCacheKeyPresent, true); assert.match(a.rawCacheKeyHash, /^[a-f0-9]{64}$/);
  assert.equal(a.upstreamCacheKeyPresent, true); assert.match(a.upstreamCacheKeyHash, /^[a-f0-9]{64}$/);
  assert.equal(a.commonPrefixItems, null); assert.equal(a.firstChangedItemIndex, null);
  assert.equal(b.commonPrefixItems, a.inputHashes.length); assert.equal(b.firstChangedItemIndex, a.inputHashes.length);
  assert.equal(a.instructionsHash, b.instructionsHash); assert.equal(a.instructionsChanged, false);
  assert.notEqual(a.inputHashes[0], a.rawInputHashes[0]);
  assert.ok(a.inputHashes.every(h => /^[a-f0-9]{32}$/.test(h)));
  assert.ok(a.omittedFields.includes('prompt_cache_retention')); assert.ok(a.omittedFields.includes('temperature'));
  assert.equal(a.previousResponseIdPresent, false); assert.equal(a.historyPrependedCount, 0);
  assert.ok(!raw.includes('SECRET_PROMPT_TEXT')); assert.ok(!raw.includes('SECRET_SYSTEM')); assert.ok(!raw.includes('SECRET_TOOL_DESC')); assert.ok(!raw.includes('SECOND_SECRET'));
  assert.ok(!raw.includes('fake-access')); assert.ok(!raw.includes(store.state.localApiKey));
});
test('cache diagnostics detect tool order changes without sorting', async t => {
  const { request, app, store } = await serverFixture(t, () => streamResponse([complete()]));
  const tool = name => ({ type: 'function', name, parameters: { type: 'object' } });
  const body = { model: 'm', prompt_cache_key: 'sess-tools', input: [{ role: 'user', content: 'x' }] };
  await (await request('/v1/responses', { ...body, tools: [tool('alpha'), tool('beta')] })).text();
  await (await request('/v1/responses', { ...body, tools: [tool('beta'), tool('alpha')] })).text();
  await app.flushUsage();
  const entries = (await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const a = entries.at(-2), b = entries.at(-1);
  assert.notEqual(a.toolNamesHash, b.toolNamesHash); assert.notEqual(a.toolsHash, b.toolsHash);
  assert.equal(b.commonPrefixItems, b.inputHashes.length);
});
test('cache diagnostics report history prepend and previous_response_id', async t => {
  const { request, app, store } = await serverFixture(t, (_url, _init, n) => streamResponse([complete(n === 1 ? 'resp_hist' : 'resp_next')]));
  await (await request('/v1/responses', { model: 'm', prompt_cache_key: 'sess-hist', input: [{ role: 'user', content: 'first' }] })).text();
  await (await request('/v1/responses', { model: 'm', prompt_cache_key: 'sess-hist', previous_response_id: 'resp_hist', input: 'continue' })).text();
  await app.flushUsage();
  const entries = (await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const b = entries.at(-1);
  assert.equal(b.previousResponseIdPresent, true); assert.ok(b.historyPrependedCount > 0);
});
test('diagnostics key is local, hex, and never written to usage log', async t => {
  const { store, request, app } = await serverFixture(t, () => streamResponse([complete()]));
  const keyRaw = (await readFile(join(store.dir, 'diagnostics.key'), 'utf8')).trim();
  assert.match(keyRaw, /^[a-f0-9]{64}$/);
  await (await request('/v1/responses', { model: 'm', input: 'x' })).text();
  await app.flushUsage();
  const usageRaw = await readFile(join(store.dir, 'usage.jsonl'), 'utf8');
  assert.ok(!usageRaw.includes(keyRaw));
});
test('diagnostics capture cache_write tokens and server prompt_cache_diagnostics', async t => {
  const response = { type: 'response.completed', response: { id: 'resp_cw', object: 'response', status: 'completed', model: 'm', output: [], usage: { input_tokens: 10, output_tokens: 2, cache_write_tokens: 8, input_tokens_details: { cached_tokens: 0, cache_write_tokens_details: { ttl_30m_tokens: 5, ttl_12h_tokens: 3 } } }, prompt_cache_diagnostics: { type: 'cache_miss', reason: 'prefix_changed', comparison_reusable_tokens: 7, cache_missed_tokens: 3 } } };
  const { request, app, store } = await serverFixture(t, () => streamResponse([response]));
  await (await request('/v1/responses', { model: 'm', input: 'x' })).text();
  await app.flushUsage();
  const e = JSON.parse((await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').at(-1));
  assert.equal(e.cacheWriteTokens, 8); assert.equal(e.cacheWriteTtl30mTokens, 5); assert.equal(e.cacheWriteTtl12hTokens, 3);
  assert.equal(e.cacheDiagnosticType, 'cache_miss'); assert.equal(e.cacheDiagnosticReason, 'prefix_changed');
  assert.equal(e.comparisonReusableTokens, 7); assert.equal(e.cacheMissedTokens, 3);
});
test('non-canonical hashes detect key order while canonical hashes match', async t => {
  const { request, app, store } = await serverFixture(t, () => streamResponse([complete()]));
  await (await request('/v1/responses', { model: 'm', prompt_cache_key: 's', input: [{ content: 'x', role: 'user' }] })).text();
  await (await request('/v1/responses', { model: 'm', prompt_cache_key: 's', input: [{ role: 'user', content: 'x' }] })).text();
  await app.flushUsage();
  const entries = (await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const a = entries.at(-2), b = entries.at(-1);
  assert.deepEqual(a.inputHashes, b.inputHashes);
  assert.notDeepEqual(a.serializedInputHashes, b.serializedInputHashes);
  assert.equal(a.inputItemKinds[0], 'message:user');
});
test('diagnostics separate tool composition, order and schema changes', async t => {
  const { request, app, store } = await serverFixture(t, () => streamResponse([complete()]));
  const tool = (name, props) => ({ type: 'function', name, parameters: { type: 'object', properties: props } });
  const body = { model: 'm', prompt_cache_key: 's', input: [{ role: 'user', content: 'x' }] };
  await (await request('/v1/responses', { ...body, tools: [tool('a', { p: { type: 'string' } }), tool('b', {})] })).text();
  await (await request('/v1/responses', { ...body, tools: [tool('b', {}), tool('a', { p: { type: 'string' } })] })).text();
  await (await request('/v1/responses', { ...body, tools: [tool('a', { p: { type: 'number' } }), tool('b', {})] })).text();
  await app.flushUsage();
  const entries = (await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const [a, b, c] = entries.slice(-3);
  assert.equal(a.toolCompositionHash, b.toolCompositionHash); assert.equal(a.toolCompositionHash, c.toolCompositionHash);
  assert.notEqual(a.toolOrderHash, b.toolOrderHash); assert.equal(a.toolOrderHash, c.toolOrderHash);
  assert.equal(a.toolSchemasHash, b.toolSchemasHash); assert.notEqual(a.toolSchemasHash, c.toolSchemasHash);
});
test('cache flags are independent and OFF by default', async t => {
  const { request, app, store, calls } = await serverFixture(t, () => streamResponse([complete()]));
  await (await request('/v1/responses', { model: 'm', input: 'x' })).text();
  await (await request('/v1/responses', { model: 'm', input: 'x' })).text();
  await app.flushUsage();
  const sent = JSON.parse(calls.at(-1).init.body);
  assert.equal(sent.prompt_cache_key, undefined); assert.equal(sent.prompt_cache_options, undefined);
  const e = JSON.parse((await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').at(-1));
  assert.equal(e.cacheKeyInjected, false); assert.equal(e.cacheDiagnosticsRequested, false);
});
test('CACHE_KEY injects only prompt_cache_key', async t => {
  process.env.ZCODE_BRIDGE_CACHE_KEY = '1';
  t.after(() => { delete process.env.ZCODE_BRIDGE_CACHE_KEY; });
  const { request, app, calls, store } = await serverFixture(t, () => streamResponse([complete()]));
  await (await request('/v1/responses', { model: 'm', input: 'x' })).text();
  await (await request('/v1/responses', { model: 'm', input: 'x' })).text();
  await app.flushUsage();
  const sent = JSON.parse(calls.at(-1).init.body);
  assert.equal(typeof sent.prompt_cache_key, 'string'); assert.equal(sent.prompt_cache_options, undefined);
  const entries = (await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const e = entries.at(-1);
  assert.equal(e.cacheKeyInjected, true);
  assert.equal(e.rawCacheKeyPresent, false); assert.equal(e.rawCacheKeyHash, null);
  assert.equal(e.upstreamCacheKeyPresent, true); assert.match(e.upstreamCacheKeyHash, /^[a-f0-9]{64}$/);
  assert.equal(entries[0].upstreamCacheKeyHash, e.upstreamCacheKeyHash);
});
test('CACHE_DIAGNOSTICS compares only same account/model/session/effort/toolset and never adds a key', async t => {
  process.env.ZCODE_BRIDGE_CACHE_DIAGNOSTICS = '1';
  t.after(() => { delete process.env.ZCODE_BRIDGE_CACHE_DIAGNOSTICS; });
  const { request, app, store, calls } = await serverFixture(t, (_url, _init, n) => streamResponse([{ type: 'response.completed', response: { id: `resp_diag_${n}`, object: 'response', status: 'completed', model: 'm', output: [], usage: { input_tokens: 1 }, prompt_cache_diagnostics: { type: 'cache_miss', reason: 'prefix_changed' } } }]));
  const body = { model: 'm', prompt_cache_key: undefined, input: 'x', reasoning: { effort: 'max' }, tools: [{ type: 'function', name: 't', parameters: { type: 'object' } }] };
  await (await request('/v1/responses', body)).text();
  await (await request('/v1/responses', body)).text();
  await (await request('/v1/responses', { ...body, reasoning: { effort: 'none' } })).text();
  await app.flushUsage();
  const sent1 = JSON.parse(calls.at(-3).init.body), sent2 = JSON.parse(calls.at(-2).init.body), sent3 = JSON.parse(calls.at(-1).init.body);
  assert.equal(sent1.prompt_cache_options, undefined);
  assert.equal(sent2.prompt_cache_options.comparison_response_id, 'resp_diag_1');
  assert.equal(sent3.prompt_cache_options, undefined);
  assert.equal(sent2.prompt_cache_key, undefined);
  const entries = (await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(entries.at(-2).cacheDiagnosticsRequested, true);
  assert.equal(entries.at(-2).cacheDiagnosticType, 'cache_miss');
  assert.equal(entries.at(-1).cacheDiagnosticsRequested, false);
});
test('CACHE_DIAGNOSTICS disables itself on SIWC 400 without retrying', async t => {
  process.env.ZCODE_BRIDGE_CACHE_DIAGNOSTICS = '1';
  t.after(() => { delete process.env.ZCODE_BRIDGE_CACHE_DIAGNOSTICS; });
  let calls = 0;
  const { request, app, store } = await serverFixture(t, (_url, init) => {
    calls++;
    if (JSON.parse(init.body).prompt_cache_options) return new Response(JSON.stringify({ error: { code: 'invalid_request_error', message: 'prompt_cache_options is not supported' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    return streamResponse([{ type: 'response.completed', response: { id: `resp_ok_${calls}`, object: 'response', status: 'completed', model: 'm', output: [], usage: { input_tokens: 1 } } }]);
  });
  const body = { model: 'm', input: 'x' };
  await (await request('/v1/responses', body)).text();
  const rejected = await request('/v1/responses', body);
  assert.equal(rejected.status, 400);
  const callsAfterRejection = calls;
  await (await request('/v1/responses', body)).text();
  await app.flushUsage();
  assert.equal(calls, callsAfterRejection + 1);
  const entries = (await readFile(join(store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(entries.at(-2).cacheDiagnosticsRejected, true);
  assert.equal(entries.at(-1).cacheDiagnosticsRequested, false);
  const health = await (await fetch(`${app.origin}/health`)).json();
  assert.equal(health.cacheDiagnostics, false);
});
