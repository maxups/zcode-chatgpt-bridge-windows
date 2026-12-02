import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { createWebSocketUpstream } from '../src/websocket.mjs';
import { startBridge } from '../src/server.mjs';
import { loadStore } from '../src/store.mjs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---- Mock Responses WebSocket server (documented wire format) ----
function mockWsServer() {
  const state = { connections: 0, creates: [], behavior: {}, responseSeq: 0, authHeaders: [] };
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (socket, req) => {
    state.connections++;
    state.authHeaders.push(req.headers.authorization || null);
    const cache = new Map(); // responseId -> {context, output}
    socket.on('message', raw => {
      let create; try { create = JSON.parse(raw.toString()); } catch { return; }
      if (create.type !== 'response.create') return;
      const streamId = create.stream_id;
      const send = message => socket.send(JSON.stringify({ type: 'message', stream_id: streamId, message }));
      const sendError = (code, status = 400) => socket.send(JSON.stringify({ type: 'error', status, stream_id: streamId, error: { type: 'invalid_request_error', code, message: code } }));
      state.creates.push({ streamId, previous_response_id: create.previous_response_id ?? null, inputLength: (create.input || []).length, model: create.model, tools: create.tools ?? null, stream: create.stream, background: create.background });

      if (state.behavior.connLevelError) {
        state.behavior.connLevelError = false;
        socket.send(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', code: 'invalid_request_error', message: 'rejected' } }));
        socket.close(1008, 'policy violation');
        return;
      }
      if (state.behavior.closeWithCode) {
        const { code, reason } = state.behavior.closeWithCode; state.behavior.closeWithCode = null;
        socket.close(code, reason); return;
      }
      if (state.behavior.dropBeforeCreate) { state.behavior.dropBeforeCreate = false; socket.close(); return; }
      const prevId = create.previous_response_id;
      if (prevId && (state.behavior.evictOnce || !cache.has(prevId))) {
        if (state.behavior.evictOnce) state.behavior.evictOnce = false;
        sendError('previous_response_not_found'); return;
      }
      const base = prevId ? cache.get(prevId).context.concat(cache.get(prevId).output) : [];
      const fullContext = base.concat(create.input || []);
      const id = `resp_${++state.responseSeq}`;
      const suf = state.behavior.fixedOutputId ? 'fixed' : id;
      const lastUser = [...(create.input || [])].reverse().find(i => i.role === 'user' || i.type === 'message');
      const text = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content ?? '');
      let output;
      if (/TOOL/.test(text)) {
        output = [{ type: 'function_call', id: `fc_${suf}`, call_id: `call_${suf}`, name: 'read_file', arguments: '{"path":"a"}', status: 'completed' }];
      } else if (/REASON/.test(text)) {
        output = [
          { type: 'reasoning', id: `rs_${suf}`, encrypted_content: `enc_${suf}`, summary: [] },
          { type: 'message', id: `msg_${suf}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `answer:${text}` }] }
        ];
      } else {
        output = [{ type: 'message', id: `msg_${suf}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `echo:${text}` }] }];
      }
      cache.set(id, { context: fullContext, output });
      const cachedTokens = prevId ? base.length * 100 : 0;
      send({ type: 'response.created', response: { id, status: 'in_progress' } });
      send({ type: 'response.in_progress', response: { id, status: 'in_progress' } });
      if (state.behavior.dropAfterInProgress) { state.behavior.dropAfterInProgress = false; socket.close(); return; }
      output.forEach((item, i) => send({ type: 'response.output_item.done', output_index: i, item }));
      send({ type: 'response.completed', response: { id, status: 'completed', model: create.model, output, usage: { input_tokens: fullContext.length * 100, output_tokens: 5, input_tokens_details: { cached_tokens: cachedTokens } } } });
    });
  });
  return new Promise(resolve => {
    wss.on('listening', () => resolve({
      state,
      port: wss.address().port,
      url: `ws://127.0.0.1:${wss.address().port}/v1/responses`,
      close: () => new Promise(r => { for (const c of wss.clients) c.close(); wss.close(r); })
    }));
  });
}

function fakeAuth(account = 'a') {
  const state = { activeAccount: account };
  return { store: { state }, token: async () => `token-${state.activeAccount}` };
}
async function collect(ws) {
  const events = [];
  let complete = null;
  for await (const e of ws.events) { events.push(e); if (e.type === 'response.completed') complete = e.response; }
  return { events, complete, diagnostics: ws.diagnostics };
}
const dev = { type: 'message', role: 'developer', content: 'stable instructions' };
const user = t => ({ type: 'message', role: 'user', content: t });
function body(input, extra = {}) { return { model: 'gpt-5.6-luna', store: false, stream: true, input, ...extra }; }

test('WS first turn sends full context; second turn continues with delta and cache hit', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    const t1 = await collect(ws.stream(body([dev, user('hello')]), { accountId: 'a' }));
    assert.equal(t1.diagnostics.fullReplay, true);
    assert.equal(t1.diagnostics.continuation, false);
    assert.equal(t1.diagnostics.inputItemsSent, 2);
    assert.equal(t1.complete.usage.input_tokens_details.cached_tokens, 0);
    const t2input = [dev, user('hello'), ...t1.complete.output, user('again')];
    const t2 = await collect(ws.stream(body(t2input), { accountId: 'a' }));
    assert.equal(t2.diagnostics.continuation, true);
    assert.equal(t2.diagnostics.fullReplay, false);
    assert.equal(t2.diagnostics.inputItemsSent, 1); // only the new user item
    assert.ok(t2.complete.usage.input_tokens_details.cached_tokens > 0);
    assert.equal(srv.state.creates[1].previous_response_id, t1.complete.id);
    assert.equal(srv.state.connections, 1);
  } finally { await ws.close(); await srv.close(); }
});

test('WS preserves tool calls and results across continuation', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    const tools = [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }];
    const t1 = await collect(ws.stream(body([dev, user('TOOL please')], { tools }), { accountId: 'a' }));
    const call = t1.complete.output.find(i => i.type === 'function_call');
    assert.ok(call);
    const t2input = [dev, user('TOOL please'), ...t1.complete.output, { type: 'function_call_output', call_id: call.call_id, output: 'file content' }, user('next')];
    const t2 = await collect(ws.stream(body(t2input, { tools }), { accountId: 'a' }));
    assert.equal(t2.diagnostics.continuation, true);
    assert.equal(srv.state.creates[1].inputLength, 2); // function_call_output + user
    assert.ok(t2.complete.usage.input_tokens_details.cached_tokens > 0);
  } finally { await ws.close(); await srv.close(); }
});

test('WS preserves encrypted reasoning across continuation', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    const reasoning = { effort: 'high' };
    const t1 = await collect(ws.stream(body([dev, user('REASON think')], { reasoning }), { accountId: 'a' }));
    const rs = t1.complete.output.find(i => i.type === 'reasoning');
    assert.ok(rs && rs.encrypted_content);
    const t2input = [dev, user('REASON think'), ...t1.complete.output, user('continue')];
    const t2 = await collect(ws.stream(body(t2input, { reasoning }), { accountId: 'a' }));
    assert.equal(t2.diagnostics.continuation, true);
    // the reasoning item is part of the reused prefix, not re-sent
    assert.equal(t2.diagnostics.inputItemsSent, 1);
  } finally { await ws.close(); await srv.close(); }
});

test('WS isolates parallel sessions on one connection via distinct lanes', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    const [a, b] = await Promise.all([
      collect(ws.stream(body([dev, user('session A')]), { accountId: 'a' })),
      collect(ws.stream(body([dev, user('session B')]), { accountId: 'a' }))
    ]);
    assert.notEqual(a.diagnostics.streamId, b.diagnostics.streamId);
    assert.equal(a.diagnostics.connectionId, b.diagnostics.connectionId);
    assert.equal(srv.state.connections, 1);
    assert.equal(a.diagnostics.continuation, false);
    assert.equal(b.diagnostics.continuation, false);
  } finally { await ws.close(); await srv.close(); }
});

test('WS isolates accounts into separate connections', async () => {
  const srv = await mockWsServer();
  const auth = fakeAuth('a');
  const ws = createWebSocketUpstream({ auth, endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    await collect(ws.stream(body([dev, user('a')]), { accountId: 'a' }));
    auth.store.state.activeAccount = 'b';
    await collect(ws.stream(body([dev, user('b')]), { accountId: 'b' }));
    assert.equal(srv.state.connections, 2);
    assert.deepEqual(srv.state.authHeaders, ['Bearer token-a', 'Bearer token-b']);
  } finally { await ws.close(); await srv.close(); }
});

test('WS resets continuation when tools change (full replay)', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    const t1 = await collect(ws.stream(body([dev, user('x')], { tools: [{ type: 'function', name: 'a', parameters: { type: 'object' } }] }), { accountId: 'a' }));
    const t2input = [dev, user('x'), ...t1.complete.output, user('y')];
    const t2 = await collect(ws.stream(body(t2input, { tools: [{ type: 'function', name: 'b', parameters: { type: 'object' } }] }), { accountId: 'a' }));
    assert.equal(t2.diagnostics.continuation, false);
    assert.equal(t2.diagnostics.fullReplay, true);
    assert.equal(srv.state.creates[1].previous_response_id, null);
  } finally { await ws.close(); await srv.close(); }
});

test('WS recovers from previous_response_not_found with a single full replay', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    const t1 = await collect(ws.stream(body([dev, user('hello')]), { accountId: 'a' }));
    srv.state.behavior.evictOnce = true; // server evicts the referenced id once
    const t2input = [dev, user('hello'), ...t1.complete.output, user('again')];
    const t2 = await collect(ws.stream(body(t2input), { accountId: 'a' }));
    assert.ok(t2.complete, 'recovered turn completed');
    assert.equal(t2.diagnostics.continuation, false); // fell back to full replay
    // exactly two creates for turn 2: failed continuation + successful full replay
    const turn2Creates = srv.state.creates.slice(1);
    assert.equal(turn2Creates.length, 2);
    assert.equal(turn2Creates[0].previous_response_id, t1.complete.id);
    assert.equal(turn2Creates[1].previous_response_id, null);
  } finally { await ws.close(); await srv.close(); }
});

test('WS does not auto-retry a disconnected turn; the next request reconnects and full-replays', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    await collect(ws.stream(body([dev, user('first')]), { accountId: 'a' }));
    srv.state.behavior.dropBeforeCreate = true; // drop the connection on the next create
    const t2 = await collect(ws.stream(body([dev, user('first'), user('second')]), { accountId: 'a' }));
    assert.equal(t2.complete, null, 'disconnected turn is not auto-retried');
    assert.ok(t2.events.some(e => e.type === 'error' && e.code === 'websocket_disconnected'));
    assert.equal(srv.state.creates.length, 2, 'exactly one create for the disconnected turn');
    // A subsequent client request reconnects and replays full context.
    const t3 = await collect(ws.stream(body([dev, user('first'), user('second'), user('third')]), { accountId: 'a' }));
    assert.ok(t3.complete, 'subsequent request recovered');
    assert.equal(t3.diagnostics.fullReplay, true);
    assert.ok(srv.state.connections >= 2);
  } finally { await ws.close(); await srv.close(); }
});

test('WS never merges independent sessions with an identical first-turn prefix', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    const a = await collect(ws.stream(body([dev, user('same')]), { accountId: 'a' }));
    const b = await collect(ws.stream(body([dev, user('same')]), { accountId: 'a' }));
    assert.equal(b.diagnostics.continuation, false);
    assert.equal(b.diagnostics.fullReplay, true);
    assert.notEqual(a.diagnostics.streamId, b.diagnostics.streamId);
  } finally { await ws.close(); await srv.close(); }
});

test('WS uses fullReplay when several completed lanes match ambiguously', async () => {
  const srv = await mockWsServer();
  srv.state.behavior.fixedOutputId = true; // identical outputs -> identical lane contexts
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    const a = await collect(ws.stream(body([dev, user('x')]), { accountId: 'a' }));
    const b = await collect(ws.stream(body([dev, user('x')]), { accountId: 'a' }));
    assert.notEqual(a.diagnostics.streamId, b.diagnostics.streamId);
    // Both lanes now have identical context; a matching continuation is ambiguous.
    const ambiguousInput = [dev, user('x'), ...a.complete.output, user('y')];
    const c = await collect(ws.stream(body(ambiguousInput), { accountId: 'a' }));
    assert.equal(c.diagnostics.continuation, false, 'ambiguity must fall back to fullReplay');
    assert.equal(c.diagnostics.fullReplay, true);
    assert.equal(srv.state.creates.at(-1).previous_response_id, null);
  } finally { await ws.close(); await srv.close(); }
});

test('WS response.create never carries HTTP stream or background fields', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    await collect(ws.stream(body([dev, user('fields')], { stream: true, background: true }), { accountId: 'a' }));
    const create = srv.state.creates[0];
    assert.equal(create.stream, undefined);
    assert.equal(create.background, undefined);
  } finally { await ws.close(); await srv.close(); }
});

test('WS closeAccount and closeAll tear down connections', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    await collect(ws.stream(body([dev, user('a')]), { accountId: 'a' }));
    assert.equal(ws.health().connections, 1);
    ws.closeAccount('a');
    assert.equal(ws.health().connections, 0);
    await collect(ws.stream(body([dev, user('b')]), { accountId: 'a' }));
    assert.equal(ws.health().connections, 1);
    ws.closeAll();
    assert.equal(ws.health().connections, 0);
  } finally { await ws.close(); await srv.close(); }
});

test('WS reconnects when the cached token has expired', async () => {
  const srv = await mockWsServer();
  const auth = { store: { state: { activeAccount: 'a' } }, token: async () => 'token-a', account: () => ({ expiresAt: Date.now() - 1000 }) };
  const ws = createWebSocketUpstream({ auth, endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    await collect(ws.stream(body([dev, user('one')]), { accountId: 'a' }));
    assert.equal(srv.state.connections, 1);
    // The cached connection token is already expired, so the next request must replace it.
    await collect(ws.stream(body([dev, user('two')]), { accountId: 'a' }));
    assert.ok(srv.state.connections >= 2, 'expired-token connection was replaced');
  } finally { await ws.close(); await srv.close(); }
});

test('WS does not duplicate a generation already started when connection drops mid-stream', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    srv.state.behavior.dropAfterInProgress = true;
    const r = await collect(ws.stream(body([dev, user('started')]), { accountId: 'a' }));
    assert.equal(r.complete, null);
    assert.ok(r.events.some(e => e.type === 'error' && e.code === 'websocket_disconnected'));
    // only one create attempt; no automatic retry of a started generation
    assert.equal(srv.state.creates.length, 1);
  } finally { await ws.close(); await srv.close(); }
});

test('WS cancellation aborts the turn without retry', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    const controller = new AbortController();
    const stream = ws.stream(body([dev, user('cancel me')]), { accountId: 'a', signal: controller.signal });
    const iter = stream.events[Symbol.asyncIterator]();
    const first = await iter.next(); // response.created
    assert.equal(first.value.type, 'response.created');
    controller.abort();
    const rest = [];
    for await (const e of { [Symbol.asyncIterator]: () => iter }) rest.push(e);
    assert.equal(srv.state.creates.length, 1);
  } finally { await ws.close(); await srv.close(); }
});

test('WS surfaces a connection-level error that has no stream_id', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true });
  try {
    srv.state.behavior.connLevelError = true;
    const r = await collect(ws.stream(body([dev, user('x')]), { accountId: 'a' }));
    assert.equal(r.complete, null);
    assert.ok(r.events.some(e => e.type === 'error' && e.code === 'invalid_request_error'), 'real error code surfaced, not a generic disconnect');
  } finally { await ws.close(); await srv.close(); }
});

test('WS logs close code, sanitized reason and server initiation', async () => {
  const srv = await mockWsServer();
  const logs = [];
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true, log: e => logs.push(e) });
  try {
    srv.state.behavior.closeWithCode = { code: 1008, reason: 'policy violation' };
    await collect(ws.stream(body([dev, user('x')]), { accountId: 'a' }));
    const d = logs.find(e => e.event === 'ws_disconnected');
    assert.ok(d);
    assert.equal(d.closeCode, 1008);
    assert.equal(d.closeReason, 'policy violation');
    assert.equal(d.initiatedBy, 'server');
  } finally { await ws.close(); await srv.close(); }
});

test('WS marks bridge-initiated closes', async () => {
  const srv = await mockWsServer();
  const logs = [];
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true, log: e => logs.push(e) });
  try {
    await collect(ws.stream(body([dev, user('x')]), { accountId: 'a' }));
    ws.closeAll();
    await new Promise(r => setTimeout(r, 50));
    assert.ok(logs.some(e => e.event === 'ws_disconnected' && e.initiatedBy === 'bridge'));
  } finally { await ws.close(); await srv.close(); }
});

test('WS logs received server event types and create field metadata safely', async () => {
  const srv = await mockWsServer();
  const logs = [];
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true, log: e => logs.push(e) });
  try {
    await collect(ws.stream(body([dev, user('metadata')], { tools: [{ type: 'function', name: 'a', parameters: { type: 'object' } }] }), { accountId: 'a' }));
    assert.ok(logs.some(e => e.event === 'ws_event' && e.eventType === 'response.created'));
    assert.ok(logs.some(e => e.event === 'ws_event' && e.eventType === 'response.completed'));
    const req = logs.find(e => e.event === 'ws_request');
    const fields = req.createFields.split(',');
    assert.ok(fields.includes('model') && fields.includes('store') && fields.includes('input'));
    assert.ok(!fields.includes('stream') && !fields.includes('background'));
    assert.equal(req.toolTypes, 'function'); // raw tools as passed; the server adapter normalizes to namespace before WS
    assert.ok(!JSON.stringify(logs).includes('metadata'));
  } finally { await ws.close(); await srv.close(); }
});

test('WS default lane (no stream_id) supports a sequential session', async () => {
  const srv = await mockWsServer();
  const ws = createWebSocketUpstream({ auth: fakeAuth(), endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true, defaultLane: true });
  try {
    const t1 = await collect(ws.stream(body([dev, user('seq')]), { accountId: 'a' }));
    assert.equal(t1.diagnostics.streamId, null);
    assert.equal(srv.state.creates[0].streamId, undefined);
    const t2 = await collect(ws.stream(body([dev, user('seq'), ...t1.complete.output, user('next')]), { accountId: 'a' }));
    assert.equal(t2.diagnostics.continuation, true);
    assert.equal(srv.state.creates[1].streamId, undefined);
    assert.ok(t2.complete.usage.input_tokens_details.cached_tokens > 0);
    assert.equal(ws.health().defaultLane, true);
  } finally { await ws.close(); await srv.close(); }
});

test('WS endpoint allowlist rejects non-OpenAI hosts by default', () => {
  assert.throws(() => createWebSocketUpstream({ auth: fakeAuth(), endpoint: 'wss://evil.example/v1/responses' }), /documented public Responses host/);
  assert.throws(() => createWebSocketUpstream({ auth: fakeAuth(), endpoint: 'ws://api.openai.com/v1/responses' }), /documented public Responses host/);
});

test('bridge integration: WS flag routes /v1/responses over WebSocket and logs diagnostics', async t => {
  const srv = await mockWsServer();
  const dir = await mkdtemp(join(tmpdir(), 'bridge-ws-'));
  const store = await loadStore(dir);
  store.state.consentBackground = true; store.state.clientBinding = { mode: 'off', allow: [] };
  store.state.activeAccount = 'a';
  store.state.accounts.a = { clientId: 'issued', subject: 'u', accessToken: 'fake', refreshToken: 'fake-r', scopes: ['openid', 'resource.invoke', 'chatgpt.tokens.use.direct'], expiresAt: Date.now() + 3600_000 };
  const app = await startBridge({ store, port: 0, websocket: { enabled: true, endpoint: srv.url, allowHosts: ['127.0.0.1'], allowPort: true } });
  t.after(async () => { await rm(dir, { recursive: true, force: true }); await srv.close(); });
  const post = input => fetch(`${app.origin}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${store.state.localApiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.6-luna', stream: true, input, tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }] }) });
  const r1 = await post([dev, user('integration')]);
  const text1 = await r1.text();
  assert.ok(text1.includes('response.completed'));
  const health = await (await fetch(`${app.origin}/health`)).json();
  assert.equal(health.websocket.enabled, true);
  assert.ok(health.websocket.connections >= 1);
  await app.close(); // flush usage + transport logs
  const usage = (await readFile(join(dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(usage.at(-1).transport, 'websocket');
  const transport = (await readFile(join(dir, 'transport.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.ok(transport.some(e => e.event === 'ws_connected'));
  assert.ok(transport.some(e => e.event === 'ws_request' && e.fullReplay === true));
  assert.ok(transport.some(e => e.event === 'ws_completed'));
  // SIWC tool normalization: the adapter wraps flat function tools into a namespace before WS.
  assert.ok(transport.some(e => e.event === 'ws_request' && e.toolTypes === 'namespace'));
});
