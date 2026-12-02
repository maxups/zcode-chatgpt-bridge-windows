import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadStore } from '../src/store.mjs';
import { startBridge } from '../src/server.mjs';
import { normalizeRequest } from '../src/adapter.mjs';
import { withBridgeProvider } from '../src/zcode-config.mjs';

const scopes = 'openid resource.invoke chatgpt.tokens.use.direct';
function connected(store) {
  store.state.activeAccount = 'a';
  store.state.accounts.a = { clientId: 'issued', subject: 'u', accessToken: 'fake', refreshToken: 'fake-r', scopes: scopes.split(' '), expiresAt: Date.now() + 3600_000 };
}
const frame = (v) => `event: ${v.type}\ndata: ${JSON.stringify(v)}\n\n`;
const complete = (id, output) => ({ type: 'response.completed', response: { id, object: 'response', status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
const msg = (text) => ({ type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
function stream(events) { return new Response(events.map(frame).join(''), { headers: { 'content-type': 'text/event-stream' } }); }

async function fixture(t, upstreamFn) {
  const dir = await mkdtemp(join(tmpdir(), 'zc4-bridge-'));
  const store = await loadStore(dir); connected(store);
  store.state.consentBackground = true;
  store.state.clientBinding = { mode: 'off', allow: [] };
  const calls = [];
  const network = async (url, init) => { calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined }); return upstreamFn(url, init, calls.length); };
  const app = await startBridge({ store, network, port: 0 });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const req = (path, body, key = store.state.localApiKey) => fetch(`${app.origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { app, store, calls, req };
}

test('ZCode 4.0.0 full-history request: forces store:false/stream:true, namespaces MCP tools', async t => {
  const { calls, req } = await fixture(t, () => stream([complete('r1', [msg('ok')])]));
  const input = {
    model: 'gpt-5-codex', store: true, stream: false,
    input: [
      { type: 'message', role: 'system', content: 'rules' },
      { type: 'message', role: 'user', content: 'ping' },
      { type: 'function_call', name: 'mcp__lab8081__echo', call_id: 'c0', arguments: '{"text":"x"}' },
      { type: 'function_call_output', call_id: 'c0', output: 'x' },
      { type: 'message', role: 'user', content: 'again' },
    ],
    tools: [
      { type: 'function', name: 'mcp__lab8081__echo', parameters: { type: 'object' } },
      { type: 'function', name: 'Bash', parameters: { type: 'object' } },
    ],
  };
  const res = await req('/v1/responses', input);
  assert.equal(res.status, 200);
  const sent = calls[0].body;
  assert.equal(sent.store, false);
  assert.equal(sent.stream, true);
  assert.ok(sent.include.includes('reasoning.encrypted_content'));
  assert.equal(sent.previous_response_id, undefined);
  assert.equal(sent.input[0].role, 'developer');
  assert.equal(sent.tools.length, 1);
  assert.equal(sent.tools[0].type, 'namespace');
  assert.equal(sent.tools[0].name, 'zcode_bridge');
  assert.deepEqual(sent.tools[0].tools.map((x) => x.name).sort(), ['Bash', 'mcp__lab8081__echo']);
  const fc = sent.input.find((i) => i.type === 'function_call');
  assert.equal(fc.namespace, 'zcode_bridge');
  assert.equal(fc.name, 'mcp__lab8081__echo');
  assert.equal(sent.input.length, 5);
  assert.equal(sent.input.find((i) => i.type === 'function_call_output').output, 'x');
});

test('ZCode 4.0.0 multi-turn MCP via full history (no previous_response_id) streams and completes', async t => {
  const { calls, req } = await fixture(t, (_u, _i, n) => stream([complete('r' + n, [msg('echo returned lab-ping')])]));
  const turn1 = await req('/v1/responses', { model: 'm', stream: true, input: 'call echo', tools: [{ type: 'function', name: 'mcp__lab8081__echo', parameters: { type: 'object' } }] });
  assert.equal(turn1.status, 200);
  assert.ok((await turn1.text()).includes('response.completed'));
  const turn2 = await req('/v1/responses', {
    model: 'm',
    stream: true,
    input: [
      { type: 'message', role: 'user', content: 'call echo' },
      { type: 'function_call', name: 'mcp__lab8081__echo', call_id: 'c1', arguments: '{"text":"lab-ping"}' },
      { type: 'function_call_output', call_id: 'c1', output: 'lab-ping' },
    ],
    tools: [{ type: 'function', name: 'mcp__lab8081__echo', parameters: { type: 'object' } }],
  });
  assert.equal(turn2.status, 200);
  const sent = calls[1].body;
  assert.equal(sent.store, false);
  assert.equal(sent.input.find((i) => i.type === 'function_call_output').output, 'lab-ping');
  assert.equal(sent.input.find((i) => i.type === 'function_call').namespace, 'zcode_bridge');
});

test('forced MCP tool_choice narrows to required without namespace rejection', () => {
  const { body } = normalizeRequest({
    model: 'm', input: 'x',
    tools: [{ type: 'function', name: 'mcp__lab8081__echo', parameters: { type: 'object' } }, { type: 'function', name: 'Bash', parameters: { type: 'object' } }],
    tool_choice: { type: 'function', name: 'mcp__lab8081__echo' },
  });
  assert.equal(body.tool_choice, 'required');
  assert.equal(body.parallel_tool_calls, false);
  assert.equal(body.tools[0].tools.length, 1);
  assert.equal(body.tools[0].tools[0].name, 'mcp__lab8081__echo');
});

test('provider_config rule matches ZCode 4.0.0 strict schema fields', () => {
  const original = { schemaVersion: 1, config: { providerOrder: ['existing'], providerConfigRules: { providerRules: [{ providerId: 'existing', config: { group: 'standard-personal', access: { type: 'api-key', apiKey: 'k' }, api: { type: 'openai-chat-completions', baseUrl: 'http://example.invalid/v1' }, personalModelIds: ['m'], modelOrder: ['m'] } }] }, modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] } } };
  const next = withBridgeProvider(original, { baseUrl: 'http://127.0.0.1:19781/v1', apiKey: 'zb_key', models: [{ id: 'gpt-5-codex', contextWindow: 200000 }] });
  const rule = next.config.providerConfigRules.providerRules.find((r) => r.providerId === 'custom:zcode-chatgpt-bridge');
  assert.equal(rule.config.group, 'standard-personal');
  assert.equal(rule.config.access.type, 'api-key');
  assert.equal(rule.config.api.type, 'openai-responses');
  assert.equal(rule.config.visibility, 'visible');
  assert.deepEqual(rule.config.personalModelIds, ['gpt-5-codex']);
  assert.equal(next.config.modelConfigRules.providerModelRules[0].config.properties.contextWindow, 200000);
  assert.equal(next.config.providerConfigRules.providerRules[0].providerId, 'existing');
});

test('chat/completions is rejected (Responses-only) and unknown continuation is fail-closed', async t => {
  const { req, calls } = await fixture(t, () => stream([complete('r', [msg('ok')])]));
  const cc = await req('/v1/chat/completions', { model: 'm', messages: [] });
  assert.equal(cc.status, 400);
  const cont = await req('/v1/responses', { model: 'm', input: 'x', previous_response_id: 'missing' });
  assert.equal(cont.status, 409);
  assert.equal(calls.length, 0);
});