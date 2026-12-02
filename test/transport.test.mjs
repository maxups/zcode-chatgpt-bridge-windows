import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import http2 from 'node:http2';
import { loadStore } from '../src/store.mjs';
import { startBridge } from '../src/server.mjs';
import { createNetwork, resolveTransportConfig } from '../src/network.mjs';
import { TransportLog } from '../src/transport-log.mjs';

const certDir = mkdtempSync(join(tmpdir(), 'bridge-tls-'));
let key; let cert;
try {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(certDir, 'key.pem'), '-out', join(certDir, 'cert.pem'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  key = readFileSync(join(certDir, 'key.pem'));
  cert = readFileSync(join(certDir, 'cert.pem'));
} catch { /* tests are skipped below when openssl is unavailable */ }
const skip = key && cert ? false : 'openssl is required for TLS transport tests';
process.on('exit', () => { try { rmSync(certDir, { recursive: true, force: true }); } catch {} });

const frame = value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
const created = { type: 'response.created', response: { id: 'resp_tls', object: 'response', status: 'in_progress', output: [] } };
const completed = { type: 'response.completed', response: { id: 'resp_tls', object: 'response', status: 'completed', model: 'm', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function tlsServer({ h2 = false, behavior = 'sse' } = {}) {
  const requests = []; const connections = new WeakMap(); let next = 1;
  const handler = (req, res) => {
    const socket = req.stream?.session?.socket ?? req.socket;
    let conn = connections.get(socket);
    if (!conn) { conn = `conn_${next++}`; connections.set(socket, conn); }
    requests.push({ httpVersion: req.httpVersion, alpn: socket.alpnProtocol, conn });
    if (behavior === '500') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":{"code":"server_error"}}'); return; }
    if (behavior === 'delay') { setTimeout(() => { if (!res.destroyed) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(); } }, 1000); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(frame(created));
    if (behavior === 'hold') return;
    if (behavior === 'break') { setTimeout(() => socket.destroy(), 30); return; }
    res.write(frame(completed)); res.end();
  };
  const server = h2 ? http2.createSecureServer({ key, cert, allowHTTP1: true }, handler) : https.createServer({ key, cert, ALPNProtocols: ['http/1.1'] }, handler);
  server.keepAliveTimeout = 120000; server.headersTimeout = 125000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { server, port: server.address().port, requests, close: () => new Promise(resolve => server.close(resolve)) };
}

function transport(port, { http2: useH2 = false, keepAliveMs = 60000, logs = [] } = {}) {
  return createNetwork({ allowHosts: ['127.0.0.1'], allowPort: true, keepAliveMs, http2: useH2, tls: { rejectUnauthorized: false }, log: entry => logs.push(entry) });
}
function bridgeNetwork(base, port) {
  const call = (url, init) => base(String(url).replace('https://api.openai.com/v1', `https://127.0.0.1:${port}/v1`), init);
  for (const key of ['transportFor', 'setPhase', 'logTransportError', 'health', 'close']) if (base[key]) call[key] = base[key].bind(base);
  call.config = base.config;
  return call;
}
async function bridgeFixture(t, network) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-transport-')); const store = await loadStore(dir);
  store.state.consentBackground = true; store.state.clientBinding = { mode: 'off', allow: [] };
  store.state.activeAccount = 'a';
  store.state.accounts.a = { clientId: 'issued', subject: 'u', accessToken: 'fake', refreshToken: 'fake-r', scopes: ['openid', 'resource.invoke', 'chatgpt.tokens.use.direct'], expiresAt: Date.now() + 3600_000 };
  const app = await startBridge({ store, network, port: 0 });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  return { store, app };
}
const post = (app, store, body, signal) => fetch(`${app.origin}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${store.state.localApiKey}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal });

test('transport config parses keepalive and HTTP/2 independently', () => {
  assert.deepEqual(resolveTransportConfig({}), { keepAliveMs: 4000, http2: false });
  assert.deepEqual(resolveTransportConfig({ ZCODE_BRIDGE_KEEPALIVE_MS: '60000' }), { keepAliveMs: 60000, http2: false });
  assert.deepEqual(resolveTransportConfig({ ZCODE_BRIDGE_KEEPALIVE_MS: '60000', ZCODE_BRIDGE_HTTP2: '1' }), { keepAliveMs: 60000, http2: true });
  assert.equal(resolveTransportConfig({ ZCODE_BRIDGE_KEEPALIVE_MS: 'nope' }).keepAliveMs, 4000);
});
test('HTTP/1.1 connections are reused across 5–10 second gaps', { skip, timeout: 30000 }, async () => {
  const srv = await tlsServer({ behavior: 'sse' }); const logs = []; const net = transport(srv.port, { logs });
  try {
    for (const delay of [0, 5500, 9500]) {
      if (delay) await sleep(delay);
      const res = await net(`https://127.0.0.1:${srv.port}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      await res.text();
    }
    assert.equal(srv.requests.length, 3);
    assert.equal(new Set(srv.requests.map(r => r.conn)).size, 1);
    assert.deepEqual(logs.filter(e => e.event === 'transport_response').map(e => e.reused), [false, true, true]);
    assert.equal(net.health().connectionsOpened, 1);
    assert.equal(net.health().lastAlpn, 'http/1.1');
  } finally { await net.close(); await srv.close(); }
});
test('HTTP/2 is negotiated through ALPN and multiplexed on one connection', { skip, timeout: 15000 }, async () => {
  const srv = await tlsServer({ h2: true, behavior: 'sse' }); const logs = []; const net = transport(srv.port, { http2: true, logs });
  try {
    for (let i = 0; i < 2; i++) {
      const res = await net(`https://127.0.0.1:${srv.port}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      await res.text();
    }
    assert.equal(srv.requests[0].httpVersion, '2.0'); assert.equal(srv.requests[0].alpn, 'h2');
    assert.equal(logs.find(e => e.event === 'transport_response').alpn, 'h2');
    assert.equal(net.health().http2, true); assert.equal(net.health().connectionsOpened, 1);
    assert.equal(logs.filter(e => e.event === 'transport_response').at(-1).reused, true);
  } finally { await net.close(); await srv.close(); }
});
test('HTTP/2 request falls back to HTTP/1.1 when the server does not offer h2', { skip, timeout: 15000 }, async () => {
  const srv = await tlsServer({ behavior: 'sse' }); const logs = []; const net = transport(srv.port, { http2: true, logs });
  try {
    const res = await net(`https://127.0.0.1:${srv.port}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    await res.text();
    assert.equal(srv.requests[0].httpVersion, '1.1'); assert.equal(srv.requests[0].alpn, 'http/1.1');
    assert.equal(logs.find(e => e.event === 'transport_response').alpn, 'http/1.1');
  } finally { await net.close(); await srv.close(); }
});
test('transport timeout is logged without retry', { skip, timeout: 15000 }, async () => {
  const srv = await tlsServer({ behavior: 'delay' }); const logs = []; const net = transport(srv.port, { logs });
  try {
    await assert.rejects(net(`https://127.0.0.1:${srv.port}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(200) }));
    const error = logs.find(e => e.event === 'transport_error');
    assert.ok(error); assert.ok(['TimeoutError', 'AbortError'].includes(error.errorName));
    assert.equal(srv.requests.length, 1);
  } finally { await net.close(); await srv.close(); }
});
test('transport log stores only whitelisted metadata', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-transport-log-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const log = new TransportLog(dir);
  await log.record({ event: 'transport_error', phase: 'stream', errorName: 'TypeError', errorCode: 'UND_ERR_SOCKET', causeCode: 'ECONNRESET', alpn: 'h2', connectionId: 'conn_7', reused: false, closeReason: 'closed', prompt: 'TOP_SECRET', authorization: 'Bearer secret' });
  await log.flush();
  const raw = await readFile(join(dir, 'transport.jsonl'), 'utf8');
  const entry = JSON.parse(raw.trim());
  assert.deepEqual(entry, { ts: entry.ts, event: 'transport_error', phase: 'stream', errorName: 'TypeError', errorCode: 'UND_ERR_SOCKET', causeCode: 'ECONNRESET', alpn: 'h2', connectionId: 'conn_7', reused: false, closeReason: 'closed' });
  assert.ok(!raw.includes('TOP_SECRET')); assert.ok(!raw.includes('Bearer secret'));
});
test('bridge logs a mid-stream break and does not retry inference', { skip, timeout: 20000 }, async t => {
  const srv = await tlsServer({ behavior: 'break' }); const logs = []; const base = transport(srv.port, { logs });
  const network = bridgeNetwork(base, srv.port); const { store, app } = await bridgeFixture(t, network);
  const res = await post(app, store, { model: 'm', stream: true, input: 'TOP_SECRET_PROMPT' });
  await res.text();
  await app.close();
  const error = logs.find(e => e.event === 'transport_error' && e.phase === 'stream');
  assert.ok(error, JSON.stringify(logs)); assert.ok(error.errorName);
  assert.equal(srv.requests.length, 1);
  assert.ok(!JSON.stringify(logs).includes('TOP_SECRET_PROMPT'));
  await base.close(); await srv.close();
});
test('bridge handles SSE success, cancellation and upstream 500 without extra retries', { skip, timeout: 25000 }, async t => {
  const okServer = await tlsServer({ behavior: 'sse' }); const okLogs = []; const okBase = transport(okServer.port, { logs: okLogs });
  const okNet = bridgeNetwork(okBase, okServer.port); const okFixture = await bridgeFixture(t, okNet);
  const ok = await post(okFixture.app, okFixture.store, { model: 'm', stream: true, input: 'hi' });
  assert.ok((await ok.text()).includes('response.completed'));
  assert.equal(okServer.requests.length, 1);
  await okFixture.app.close(); await okBase.close(); await okServer.close();

  const hold = await tlsServer({ behavior: 'hold' }); const holdLogs = []; const holdBase = transport(hold.port, { logs: holdLogs });
  const holdNet = bridgeNetwork(holdBase, hold.port); const holdFixture = await bridgeFixture(t, holdNet);
  const controller = new AbortController();
  const pending = post(holdFixture.app, holdFixture.store, { model: 'm', stream: true, input: 'cancel' }, controller.signal).catch(() => {});
  await sleep(150); controller.abort(); await pending; await sleep(100);
  await holdFixture.app.close();
  assert.equal(hold.requests.length, 1);
  const usage = (await readFile(join(holdFixture.store.dir, 'usage.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(usage.at(-1).errorCode, 'cancelled'); assert.equal(usage.at(-1).httpStatus, 499);
  await holdBase.close(); await hold.close();

  const fail = await tlsServer({ behavior: '500' }); const failLogs = []; const failBase = transport(fail.port, { logs: failLogs });
  const failNet = bridgeNetwork(failBase, fail.port); const failFixture = await bridgeFixture(t, failNet);
  const failed = await post(failFixture.app, failFixture.store, { model: 'm', stream: true, input: 'fail' });
  assert.equal(failed.status, 500);
  await failed.text();
  assert.equal(fail.requests.length, 1);
  await failFixture.app.close(); await failBase.close(); await fail.close();
});
