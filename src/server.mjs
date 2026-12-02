import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { AuthManager } from './auth.mjs';
import { Upstream } from './upstream.mjs';
import { normalizeRequest, HistoryCache, sseEvents } from './adapter.mjs';
import { BridgeError, safeError, createNetwork } from './network.mjs';
import { VERSION, atomicJson } from './store.mjs';
import { configureZCode, PROVIDER_ID } from './zcode-config.mjs';
import { evaluateClientBinding, lookupClientExecutable } from './client-binding.mjs';
import { PROVIDER_NAME, errorMessage, normalizeLocale } from './i18n.mjs';
import { UsageLog } from './usage.mjs';
import { TransportLog } from './transport-log.mjs';
import { createWebSocketUpstream } from './websocket.mjs';
import { createDiagnostics, loadDiagnosticsKey } from './diagnostics.mjs';

const USAGE_URL = 'https://chatgpt.com/settings/usage';
const QUOTA_CODE = /(?:subscription_sharing_usage_limit_exceeded|usage_limit|quota|rate_limit)/i;

const PUBLIC = new URL('../public/', import.meta.url);
const equal = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
async function readBody(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw new BridgeError(415, 'json_required', '请发送 application/json。');
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 32 * 1024 * 1024) throw new BridgeError(413, 'body_too_large', '请求超过 32 MB。'); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new BridgeError(400, 'invalid_json', '请求 JSON 无效。'); }
}
function json(res, status, body) { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); }
function event(res, value) { return res.write(`event: ${value.type || 'error'}\ndata: ${JSON.stringify(value)}\n\n`); }
function drained(res) {
  return new Promise(resolve => {
    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
    res.once('drain', done); res.once('close', done);
  });
}
export async function startBridge({ store, network, port = store.state.port, auth, upstream, wsUpstream, websocket } = {}) {
  const transportLog = new TransportLog(store.dir);
  const ownsNetwork = !network;
  network ||= createNetwork({ log: entry => transportLog.record(entry) });
  auth ||= new AuthManager(store, network); upstream ||= new Upstream(auth, network);
  const wsEnabled = websocket?.enabled ?? process.env.ZCODE_BRIDGE_WEBSOCKET === '1';
  const ownsWs = wsEnabled && !wsUpstream;
  if (wsEnabled && !wsUpstream) wsUpstream = createWebSocketUpstream({ auth, defaultLane: process.env.ZCODE_BRIDGE_WS_DEFAULT_LANE === '1', continuation: process.env.ZCODE_BRIDGE_WS_CONTINUATION === '1', ...(websocket ?? {}), log: entry => transportLog.record(entry) });
  const history = new HistoryCache(); const active = new Set(); const backgrounds = new Set();
  const stats = { startedAt: new Date().toISOString(), completed: 0, failed: 0, cancelled: 0, bindingWarnings: 0, lastError: null, lastRequest: null };
  const usage = new UsageLog(store.dir);
  const diagnostics = createDiagnostics(await loadDiagnosticsKey(store.dir));
  const diagnosticSessions = new Map();
  // Independent opt-in flags (documented Responses API fields only). Default OFF.
  const cacheKeyEnabled = process.env.ZCODE_BRIDGE_CACHE_KEY === '1';
  let cacheDiagnosticsActive = process.env.ZCODE_BRIDGE_CACHE_DIAGNOSTICS === '1';
  const cacheDiagnosticsBaselines = new Map();
  let origin;
  let pluginStatusTimer;
  let usageWrites = Promise.resolve();
  function authorizedAccount() {
    const account = auth.account();
    if (!account?.accessToken) return null;
    const scopes = Array.isArray(account.scopes) ? account.scopes : [];
    // Older records may predate stored scopes; an access token is enough then.
    if (scopes.length && (!scopes.includes('chatgpt.tokens.use.direct') || !scopes.includes('resource.invoke'))) return null;
    return account;
  }
  async function writePluginStatus(stopped = false) {
    const account = stopped ? null : authorizedAccount();
    await atomicJson(join(store.dir, 'plugin-status.json'), {
      authorized: !!account,
      planType: account?.planType ?? null,
      providerId: PROVIDER_ID,
      providerName: PROVIDER_NAME,
      usageUrl: USAGE_URL,
      port: origin ? Number(new URL(origin).port) : store.state.port,
      updatedAt: new Date().toISOString()
    });
  }
  async function writeUsageSummary() {
    await atomicJson(join(store.dir, 'usage-summary.json'), await usage.summary());
  }
  function queueSummary() {
    usageWrites = usageWrites.catch(() => {}).then(() => writeUsageSummary()).catch(() => {});
    return usageWrites;
  }
  async function flushUsage() {
    while (true) {
      const pending = usageWrites;
      await pending.catch(() => {});
      if (pending === usageWrites) break;
    }
    await usage.queue.catch(() => {});
  }
  function tokenMetrics(source) {
    const value = source && typeof source === 'object' ? source : {};
    const writeDetails = value.input_tokens_details?.cache_write_tokens_details ?? value.cache_write_tokens_details;
    return {
      inputTokens: value.input_tokens,
      cachedTokens: value.input_tokens_details?.cached_tokens,
      outputTokens: value.output_tokens,
      reasoningTokens: value.output_tokens_details?.reasoning_tokens,
      cacheWriteTokens: value.cache_write_tokens,
      cacheWriteTtl30mTokens: writeDetails?.ttl_30m_tokens,
      cacheWriteTtl12hTokens: writeDetails?.ttl_12h_tokens
    };
  }
  const server = createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store'); res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', cancel);
    try {
      if (req.headers.host !== new URL(origin).host) throw new BridgeError(403, 'invalid_host', '请使用 127.0.0.1 本地地址。');
      if (req.headers.origin && req.headers.origin !== origin) throw new BridgeError(403, 'invalid_origin', '拒绝跨站请求。');
      const url = new URL(req.url, origin); const path = url.pathname;
      if (req.method === 'GET' && path === '/health') return json(res, 200, { ok: true, version: VERSION, cacheDiagnostics: cacheDiagnosticsActive, cacheKey: cacheKeyEnabled, transport: network.health?.() ?? null, websocket: wsUpstream ? wsUpstream.health() : { enabled: false } });
      if (req.method === 'GET' && ['/', '/app.js', '/i18n.js', '/style.css'].includes(path)) {
        const file = path === '/' ? 'index.html' : path.slice(1);
        const content = await readFile(new URL(file, PUBLIC));
        res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8' }); res.end(content); return;
      }
      if (req.method === 'GET' && path === '/auth/callback') {
        try { await auth.callback(url.searchParams); for (const c of active) c.abort(); history.clear(); upstream.catalogs.clear(); await writePluginStatus(); res.writeHead(303, { location: '/?login=success' }); res.end(); }
        catch (e) { const error = safeError(e); stats.lastError = error.code; res.writeHead(error.status, { 'content-type': 'text/plain; charset=utf-8' }); res.end(`${error.message}\n请回到桥接控制页重新开始登录。`); }
        return;
      }
      const expectedKey = path.startsWith('/v1/') ? store.state.localApiKey : store.state.managementKey;
      if (!equal(req.headers.authorization || '', `Bearer ${expectedKey}`)) throw new BridgeError(401, 'unauthorized', '本地访问密钥无效。请通过桥接控制台进入。');
      // Best-effort client attribution for the model API. A static provider key
      // is not proof that the caller is ZCode; on Windows we resolve the TCP peer's
      // owning executable and compare it with the configured allowlist.
      if (path.startsWith('/v1/')) {
        const binding = store.state.clientBinding || { mode: 'warn', allow: ['ZCode.exe'] };
        if (binding.mode !== 'off') {
          const clientPath = lookupClientExecutable({ clientPort: req.socket.remotePort, serverPort: req.socket.localPort });
          const verdict = evaluateClientBinding({ clientPath, allow: binding.allow, mode: binding.mode });
          if (!verdict.allowed) throw new BridgeError(403, 'client_not_allowed', '桥接仅允许已连接的 ZCode 客户端使用。若确需受控调试，请在 state.json 将 clientBinding.mode 设为 off。');
          if (verdict.reason !== 'allowlisted') stats.bindingWarnings++;
        }
      }
      if (req.method === 'GET' && path === '/api/status') return json(res, 200, { version: VERSION, locale: store.state.locale, accounts: auth.list(), pendingLogin: !!auth.pending && auth.pending.expiresAt > Date.now(), consentBackground: store.state.consentBackground === true, clientBinding: store.state.clientBinding, usageUrl: USAGE_URL, stats, baseUrl: `${origin}/v1`, activeRequests: active.size });
      if (req.method === 'GET' && path === '/api/usage') return json(res, 200, await usage.summary());
      if (req.method === 'GET' && path === '/api/setup') return json(res, 200, { providerName: PROVIDER_NAME, baseUrl: `${origin}/v1`, apiFormat: 'openai-responses', localApiKey: store.state.localApiKey, locale: store.state.locale, consentBackground: store.state.consentBackground === true, usageUrl: USAGE_URL });
      if (req.method === 'POST' && path === '/api/locale') { const body = await readBody(req); store.state.locale = normalizeLocale(body.locale); await store.save(); return json(res, 200, { ok: true, locale: store.state.locale }); }
      if (req.method === 'POST' && path === '/api/consent') { const body = await readBody(req); const next = body.background === true; store.state.consentBackground = next; await store.save();
        // Revocation takes effect immediately: in-flight background requests stop,
        // and new background requests are rejected until consent is granted again.
        let stopped = 0; if (!next) { for (const c of backgrounds) { c.abort(); stopped++; } backgrounds.clear(); }
        return json(res, 200, { ok: true, consentBackground: next, stoppedBackgroundRequests: stopped }); }
      if (req.method === 'POST' && path === '/api/zcode/configure') { await readBody(req); const models = await upstream.models(); return json(res, 200, await configureZCode(store, { baseUrl: `${origin}/v1`, apiKey: store.state.localApiKey, models })); }
      if (req.method === 'POST' && path === '/api/login') { const body = await readBody(req); return json(res, 200, { url: auth.begin(body.accountId, origin) }); }
      if (req.method === 'POST' && path === '/api/logout') { const body = await readBody(req); for (const c of active) c.abort(); wsUpstream?.closeAll?.(); const result = await auth.logout(body.accountId); history.clear(); upstream.catalogs.clear(); await writePluginStatus(); return json(res, 200, result); }
      if (req.method === 'POST' && path === '/api/select') { const body = await readBody(req); for (const c of active) c.abort(); wsUpstream?.closeAll?.(); await auth.select(body.accountId); history.clear(); upstream.catalogs.clear(); await writePluginStatus(); return json(res, 200, { ok: true }); }
      if (req.method === 'GET' && ['/api/models', '/v1/models'].includes(path)) {
        const models = await upstream.models(url.searchParams.get('refresh') === '1');
        return json(res, 200, path === '/v1/models' ? { object: 'list', data: models.map(m => ({ id: m.id, object: 'model', owned_by: 'openai', created: 0 })) } : { models });
      }
      if (req.method === 'POST' && path === '/v1/chat/completions') throw new BridgeError(400, 'responses_required', '请将 ZCode 供应商接口格式设为 OpenAI Responses；此桥接使用 /v1/responses。');
      if (req.method === 'POST' && path === '/v1/responses') {
        if (active.size >= 8) throw new BridgeError(429, 'too_many_requests', '本地同时请求达到上限，请稍后重试。');
        const input = await readBody(req); const accountId = store.state.activeAccount;
        // Responses API default is stream=false. ZCode's auxiliary calls (session
        // title, memory extraction, WebFetch processing, memory recall) omit the
        // field, so they are non-streaming. The bridge cannot identify the caller's
        // operation, therefore a conservative policy applies: every non-streaming
        // request needs explicit background consent and is rejected before any
        // upstream call. reasoning=none is NOT used as a background signal.
        const wantsStream = input?.stream === true;
        const background = !wantsStream;
        if (background && store.state.consentBackground !== true)
          throw new BridgeError(403, 'background_consent_required', '后台请求需要先在控制台同意使用 ChatGPT 套餐。');
        const prior = history.get(accountId, input.previous_response_id);
        const { body, omitted } = normalizeRequest(input, prior);
        const sessionKey = diagnostics.sessionHash(input);
        const comboKey = `${accountId}|${body.model}|${sessionKey}|${body.reasoning?.effort ?? ''}|${diagnostics.hashJson(body.tools ?? null)}`;
        let cacheKeyInjected = false;
        let cacheDiagnosticsRequested = false;
        let cacheDiagnosticsRejected = false;
        if (cacheKeyEnabled && (body.prompt_cache_key === undefined || body.prompt_cache_key === null)) { body.prompt_cache_key = sessionKey; cacheKeyInjected = true; }
        if (cacheDiagnosticsActive) {
          const baseline = cacheDiagnosticsBaselines.get(comboKey);
          if (baseline) { body.prompt_cache_options = { ...(body.prompt_cache_options || {}), comparison_response_id: baseline }; cacheDiagnosticsRequested = true; }
        }
        const previousSession = diagnosticSessions.get(sessionKey);
        const diag = diagnostics.build({ raw: input, body, omitted, historyCount: prior.length, previousInputHashes: previousSession?.inputHashes });
        diagnosticSessions.set(sessionKey, { inputHashes: diag.inputHashes, at: Date.now() });
        if (diagnosticSessions.size > 128) {
          const oldest = [...diagnosticSessions.entries()].sort((a, b) => a[1].at - b[1].at)[0];
          diagnosticSessions.delete(oldest[0]);
        }
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60_000)]);
        active.add(controller); if (background) backgrounds.add(controller);
        let transportContext;
        let wsDiagnostics;
        const started = Date.now(); let terminal = false; let complete; let heartbeat;
        let failureCode; let failureStatus = 502; let failureQuota = false; let failureCounted = false; let failureUsage; let usageLogged = false;
        let cacheDiagnostics = null;
        const outputItems = new Map();
        const requestUsage = (httpStatus, errorCode, sourceUsage, quotaExceeded = false) => {
          if (usageLogged) return;
          usageLogged = true;
          const entry = {
            ts: new Date().toISOString(),
            model: body.model,
            durationMs: Date.now() - started,
            mode: background ? 'background' : 'foreground',
            httpStatus
          };
          if (typeof body.reasoning?.effort === 'string' && body.reasoning.effort) entry.reasoningEffort = body.reasoning.effort;
          for (const [key, value] of Object.entries(tokenMetrics(sourceUsage))) if (Number.isFinite(value)) entry[key] = value;
          if (errorCode) entry.errorCode = String(errorCode).slice(0, 100);
          if (quotaExceeded) entry.quotaExceeded = true;
          Object.assign(entry, diag);
          entry.cacheKeyInjected = cacheKeyInjected;
          entry.cacheDiagnosticsRequested = cacheDiagnosticsRequested;
          entry.cacheDiagnosticsRejected = cacheDiagnosticsRejected;
          entry.transport = wsDiagnostics ? 'websocket' : 'http';
          if (cacheDiagnostics && typeof cacheDiagnostics === 'object') {
            if (typeof cacheDiagnostics.type === 'string') entry.cacheDiagnosticType = cacheDiagnostics.type.slice(0, 64);
            if (typeof cacheDiagnostics.reason === 'string') entry.cacheDiagnosticReason = cacheDiagnostics.reason.slice(0, 128);
            if (Number.isFinite(cacheDiagnostics.comparison_reusable_tokens)) entry.comparisonReusableTokens = cacheDiagnostics.comparison_reusable_tokens;
            if (Number.isFinite(cacheDiagnostics.cache_missed_tokens)) entry.cacheMissedTokens = cacheDiagnostics.cache_missed_tokens;
          }
          usageWrites = usageWrites.catch(() => {}).then(() => usage.record(entry)).then(() => writeUsageSummary()).catch(() => {});
        };
        try {
          let upstreamEvents;
          if (wsUpstream) {
            // The WebSocket transport serves the turn only when it can prove the request
            // will be alone on its lane. A busy default lane or a failed connect returns
            // a fallback marker before anything is sent upstream for this request, so the
            // HTTP/2 + SSE path takes over without duplicating a started generation.
            const ws = await wsUpstream.stream(body, { signal, accountId, rawInput: input });
            if (ws?.fallback) upstreamEvents = null;
            else { upstreamEvents = ws.events; wsDiagnostics = ws.diagnostics; }
          }
          if (!upstreamEvents) {
            const response = await upstream.request('/responses', { method: 'POST', body: JSON.stringify(body), signal });
            transportContext = network.transportFor?.(response) ?? null;
            network.setPhase?.(transportContext, 'stream');
            // Some official edge responses omit Content-Type while returning valid SSE.
            // An explicit incompatible type is rejected; otherwise the SSE parser validates every frame.
            const contentType = response.headers.get('content-type');
            if (contentType && !contentType.includes('text/event-stream')) throw new BridgeError(502, 'sse_expected', '上游未返回流式响应。');
            upstreamEvents = sseEvents(response.body);
          }
          // Upstream is always asked to stream (adapter forces stream:true/store:false);
          // non-streaming clients get the collected response.completed as JSON.
          if (wantsStream) { res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-accel-buffering': 'no' }); res.flushHeaders(); heartbeat = setInterval(() => { if (!res.destroyed && !res.writableNeedDrain) res.write(': keepalive\n\n'); }, 20_000); heartbeat.unref(); }
          for await (const value of upstreamEvents) {
            if (value.type === 'response.output_item.done' && Number.isInteger(value.output_index) && value.item) outputItems.set(value.output_index, value.item);
            if (value.type === 'response.completed') {
              if (!value.response?.id || !Array.isArray(value.response.output)) throw new BridgeError(502, 'response_invalid', '完成事件缺少响应内容。');
              // ChatGPT plan streams can use a thin terminal envelope (output: []).
              // Completed item events are the authoritative content in that case.
              if (!value.response.output.length && outputItems.size) value.response.output = [...outputItems.entries()].sort((a,b) => a[0]-b[0]).map(([,item]) => item);
              complete = value.response;
              cacheDiagnostics = complete.prompt_cache_diagnostics ?? null;
              if (cacheDiagnosticsActive && complete.id) {
                cacheDiagnosticsBaselines.set(comboKey, complete.id);
                if (cacheDiagnosticsBaselines.size > 256) cacheDiagnosticsBaselines.delete(cacheDiagnosticsBaselines.keys().next().value);
              }
              history.set(accountId, complete.id, body.input, complete.output);
              terminal = true;
              requestUsage(200, undefined, complete.usage);
            }
            if (['response.failed', 'response.incomplete', 'error'].includes(value.type)) {
              failureCode = String(value.response?.error?.code || value.code || value.type || 'response_failed').slice(0, 100);
              // Preserve the documented incomplete reason (for example max_output_tokens)
              // instead of collapsing every truncation into one opaque code.
              const reason = value.type === 'response.incomplete' ? value.response?.incomplete_details?.reason : null;
              if (typeof reason === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(reason)) failureCode = `incomplete_${reason}`.slice(0, 100);
              failureQuota = QUOTA_CODE.test(failureCode) || value.response?.error?.status === 429 || value.status === 429;
              failureStatus = failureQuota ? 429 : 502;
              if (failureQuota) { value.manage_usage_url = USAGE_URL; value.status = 429; }
              terminal = true; stats.failed++; failureCounted = true; stats.lastError = failureCode;
              failureUsage = value.response?.usage;
            }
            if (wantsStream && !event(res, value)) await drained(res);
            if (terminal) break;
          }
          if (!terminal) throw new BridgeError(502, 'stream_interrupted', '流式响应未收到完成事件。请重试。');
          if (complete) { stats.completed++; stats.lastError = null; }
          stats.lastRequest = { model: body.model, durationMs: Date.now() - started, completed: !!complete, omitted };
          if (!wantsStream) {
            // Non-streaming client: only a completed response is a successful JSON reply.
            // A failed or incomplete upstream stream becomes an HTTP error so the client
            // does not treat an empty envelope as a finished turn.
            if (!complete) {
              requestUsage(failureStatus, failureCode || 'response_failed', failureUsage, failureQuota);
              throw new BridgeError(failureStatus, failureCode || 'response_failed', errorMessage(store.state.locale, failureCode || 'response_failed'));
            }
            json(res, 200, complete);
          } else {
            // Streaming clients already received the terminal SSE event; record it once.
            if (!complete && failureCode) requestUsage(200, failureCode, failureUsage, failureQuota);
            res.end();
          }
        } catch (e) {
          if (controller.signal.aborted) { stats.cancelled++; requestUsage(499, 'cancelled'); }
          else {
            // Log the undici/fetch exception without request or response content.
            if (!(e instanceof BridgeError)) network.logTransportError?.(e, transportContext, 'stream');
            // The overall request budget elapsed (AbortSignal.timeout) or the
            // upstream socket timed out: surface 504 instead of a generic 502.
            const timedOut = ['TimeoutError', 'AbortError', 'HeadersTimeoutError', 'BodyTimeoutError'].includes(e?.name);
            const normalized = timedOut ? new BridgeError(504, 'request_timeout', errorMessage(store.state.locale, 'request_timeout')) : e;
            const error = safeError(normalized);
            // SIWC may reject the documented diagnostics parameter; disable without retrying.
            if (cacheDiagnosticsRequested && error.status === 400) { cacheDiagnosticsActive = false; cacheDiagnosticsRejected = true; }
            if (!failureCounted) stats.failed++;
            stats.lastError = error.code;
            requestUsage(error.status, error.code, undefined, error.status === 429 || QUOTA_CODE.test(error.code));
            if (timedOut) throw normalized;
          }
          throw e;
        }
        finally {
          clearInterval(heartbeat); active.delete(controller); backgrounds.delete(controller);
          // Release the upstream generator even if the loop exited abnormally, so a
          // WebSocket lane is never left marked in-flight.
          try { await upstreamEvents?.return?.(); } catch {}
        }
        return;
      }
      throw new BridgeError(404, 'not_found', '接口不存在。');
    } catch (error) {
      if (res.destroyed) return;
      const locale = store.state.locale;
      // A server-initiated abort (consent revocation, logout, account switch)
      // must terminate the client request instead of leaving it hanging.
      if (controller.signal.aborted) {
        const revoked = { type: 'bridge_error', code: 'background_consent_revoked', message: errorMessage(locale, 'background_consent_revoked') };
        if (res.headersSent) { event(res, { type: 'error', code: revoked.code, message: revoked.message }); res.end(); }
        else json(res, 409, { error: revoked });
        return;
      }
      const e = safeError(error);
      const message = errorMessage(locale, e.code, e.message);
      if (res.headersSent) { event(res, { type: 'error', code: e.code, message }); res.end(); }
      else {
        const payload = { type: 'bridge_error', code: e.code, message };
        // SIWC limit-state: point the client at ChatGPT usage management.
        if (e.status === 429 || /limit|quota|usage/i.test(e.code)) payload.manage_usage_url = USAGE_URL;
        json(res, e.status, { error: payload });
      }
    }
  });
  server.requestTimeout = 60_000; server.headersTimeout = 15_000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${server.address().port}`;
  await writePluginStatus().catch(() => {});
  await writeUsageSummary().catch(() => {});
  pluginStatusTimer = setInterval(() => { writePluginStatus().catch(() => {}); queueSummary(); }, 30_000);
  pluginStatusTimer.unref?.();
  return { server, origin, auth, upstream, history, stats, usage, flushUsage, close: async () => {
    clearInterval(pluginStatusTimer);
    for (const c of active) c.abort();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (ownsNetwork) await network.close?.();
    if (ownsWs) await wsUpstream.close?.();
    await transportLog.flush();
    await flushUsage();
    await writeUsageSummary().catch(() => {});
    await writePluginStatus(true).catch(() => {});
  } };
}
