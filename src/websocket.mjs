// Responses WebSocket transport (opt-in via ZCODE_BRIDGE_WEBSOCKET=1).
// Documented protocol: https://developers.openai.com/api/docs/guides/websocket-mode
// SIWC supports connection-local continuation only (preview-limitations). store=false.
// Continuation (previous_response_id) is a separate opt-in flag
// (ZCODE_BRIDGE_WS_CONTINUATION=1); with it off every turn sends the full context.
// This module never reads Codex credentials and never uses backend-api or undocumented headers.
import WebSocket from 'ws';
import { BridgeError } from './network.mjs';

const DEFAULT_ENDPOINT = 'wss://api.openai.com/v1/responses';
const DEFAULT_HOSTS = ['api.openai.com'];
const MAX_CONNECTION_AGE_MS = 55 * 60_000; // rotate before the documented 60-minute limit
const MAX_LANES = 32;
const STREAM_ID_RE = /^[a-zA-Z0-9_.-]{1,256}$/;

// Stable (sorted-key) serialization for semantic context equality. Key order in the
// client's JSON does not change the rendered prompt, so continuation must not depend on it.
function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
}
function prefixEqual(items, context) {
  if (items.length < context.length) return false;
  for (let i = 0; i < context.length; i++) if (stable(items[i]) !== stable(context[i])) return false;
  return true;
}
// Sanitize a WebSocket close reason: printable ASCII only, bounded length. Never
// reflects tokens or prompt content (the close reason is a short server phrase).
function cleanReason(value) {
  if (value == null) return undefined;
  const s = (Buffer.isBuffer(value) ? value.toString('utf8') : String(value)).replace(/[^\x20-\x7E]/g, '').trim();
  return s ? s.slice(0, 120) : undefined;
}
function settingsKey(body) {
  return stable({
    tools: body.tools ?? null,
    reasoning: body.reasoning ?? null,
    instructions: body.instructions ?? null,
    tool_choice: body.tool_choice ?? null,
    parallel_tool_calls: body.parallel_tool_calls ?? null,
    text: body.text ?? null,
    include: body.include ?? null,
    service_tier: body.service_tier ?? null
  });
}

// A lane is one ordered conversation (stream_id) on a connection.
function makeLane(streamId) {
  return {
    streamId,
    model: null,
    settings: null,
    lastInput: [],
    lastOutput: [],
    previousResponseId: null,
    inFlight: false,
    queue: [],
    waiter: null,
    closed: false,
    lastUsed: Date.now()
  };
}
function push(lane, event) {
  if (lane.waiter) { const w = lane.waiter; lane.waiter = null; w({ value: event, done: false }); }
  else lane.queue.push(event);
}
function nextEvent(lane, signal) {
  if (lane.queue.length) return Promise.resolve({ value: lane.queue.shift(), done: false });
  if (lane.closed) return Promise.resolve({ value: undefined, done: true });
  return new Promise(resolve => {
    lane.waiter = resolve;
    signal?.addEventListener('abort', () => {
      if (lane.waiter === resolve) { lane.waiter = null; resolve({ value: undefined, done: true }); }
    }, { once: true });
  });
}

export function createWebSocketUpstream({
  auth,
  endpoint = DEFAULT_ENDPOINT,
  allowHosts = DEFAULT_HOSTS,
  allowPort = false,
  defaultLane = false,
  continuation = false,
  log = () => {},
  connectImpl = (url, headers) => new WebSocket(url, { headers }),
  now = () => Date.now()
} = {}) {
  const target = new URL(endpoint);
  const protoOk = target.protocol === 'wss:' || (allowPort && target.protocol === 'ws:');
  if (!protoOk || !allowHosts.includes(target.hostname) || (!allowPort && target.port) || target.username || target.password) {
    throw new Error('WebSocket endpoint must be the documented public Responses host.');
  }
  const connections = new Map(); // key: account|model -> connection
  const pending = new Map(); // key: account|model -> in-flight connect promise
  let nextLane = 1;
  let nextConn = 1;
  let closed = false;

  function connectionKey(account, model) { return `${account}|${model}`; }

  async function openConnection(account, model) {
    const token = await auth.token();
    const headers = { authorization: `Bearer ${token}` };
    const socket = connectImpl(endpoint, headers);
    const conn = {
      id: `ws_${nextConn++}`,
      account, model, socket,
      lanes: new Map(),
      openedAt: now(),
      expiresAt: auth.account?.()?.expiresAt ?? 0,
      ready: false,
      dead: false,
      closedByBridge: false
    };
    await new Promise((resolve, reject) => {
      const onOpen = () => { cleanup(); conn.ready = true; resolve(); };
      const onError = err => { cleanup(); reject(err); };
      const onClose = () => { cleanup(); reject(new Error('websocket_closed_before_open')); };
      const cleanup = () => {
        socket.removeEventListener?.('open', onOpen);
        socket.removeEventListener?.('error', onError);
        socket.removeEventListener?.('close', onClose);
      };
      socket.addEventListener?.('open', onOpen);
      socket.addEventListener?.('error', onError);
      socket.addEventListener?.('close', onClose);
    });
    socket.addEventListener?.('message', ev => onMessage(conn, ev));
    socket.addEventListener?.('close', (a, b) => {
      const code = typeof a === 'number' ? a : a?.code;
      const reason = typeof a === 'number' ? b : a?.reason;
      onDead(conn, 'closed', code, reason);
    });
    socket.addEventListener?.('error', () => onDead(conn, 'socket_error'));
    log({ event: 'ws_connected', connectionId: conn.id, account, model });
    return conn;
  }

  // Close a socket on behalf of the bridge (logout, account switch, rotation, shutdown).
  function bridgeClose(conn) {
    conn.closedByBridge = true;
    try { conn.socket.close?.(1000, 'bridge_close'); } catch {}
  }

  function onMessage(conn, ev) {
    let frame;
    try { frame = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString()); }
    catch { return; }
    // Wire format: {type:'message', stream_id, message:<Responses event>} or {type:'error',...}.
    // Also tolerate unwrapped Responses events for robustness.
    let event, streamId;
    if (frame.type === 'message' && frame.message) { event = frame.message; streamId = frame.stream_id ?? frame.message.stream_id; }
    else if (frame.type === 'error') { event = { type: 'error', code: frame.error?.code, message: frame.error?.message, response: { error: frame.error }, status: frame.status }; streamId = frame.stream_id; }
    else if (typeof frame.type === 'string' && frame.type.startsWith('response.')) { event = frame; streamId = frame.stream_id; }
    else return;
    // Safe diagnostic: event type and lane only, never content.
    log({ event: 'ws_event', connectionId: conn.id, streamId: streamId ?? undefined, eventType: event.type, errorCode: event.type === 'error' ? event.code : undefined });
    if (event.type === 'error' && streamId == null) {
      // Connection-level error (no stream_id): surface it to every active lane so a
      // pending request reports the real code instead of a generic disconnect.
      for (const lane of conn.lanes.values()) if (!lane.closed) push(lane, event);
      return;
    }
    const lane = findLaneByStream(conn, streamId);
    if (lane) push(lane, event);
    else if (event.type === 'error') log({ event: 'ws_error_unrouted', connectionId: conn.id, streamId: streamId ?? undefined, errorCode: event.code });
  }

  function findLaneByStream(conn, streamId) {
    if (streamId == null) {
      // default lane: the single lane without an explicit stream id, if any
      for (const lane of conn.lanes.values()) if (lane.streamId == null) return lane;
      return null;
    }
    return conn.lanes.get(streamId) ?? null;
  }

  function onDead(conn, reason, closeCode, closeReason) {
    if (conn.dead) return;
    conn.dead = true;
    conn.ready = false;
    for (const lane of conn.lanes.values()) {
      lane.previousResponseId = null; // connection-local cache is gone
      lane.closed = true;
      push(lane, { type: 'error', code: 'websocket_disconnected', message: reason, response: { error: { code: 'websocket_disconnected' } } });
    }
    log({
      event: 'ws_disconnected',
      connectionId: conn.id,
      reason,
      closeCode: Number.isInteger(closeCode) ? closeCode : undefined,
      closeReason: cleanReason(closeReason),
      initiatedBy: conn.closedByBridge ? 'bridge' : 'server'
    });
    connections.delete(connectionKey(conn.account, conn.model));
  }

  async function getConnection(account, model) {
    const key = connectionKey(account, model);
    const existing = connections.get(key);
    const expiryOk = !existing?.expiresAt || now() < existing.expiresAt - 30_000;
    if (existing && !existing.dead && existing.ready && expiryOk && now() - existing.openedAt < MAX_CONNECTION_AGE_MS) return existing;
    if (pending.has(key)) return pending.get(key);
    const task = (async () => {
      const stale = connections.get(key);
      if (stale) { bridgeClose(stale); connections.delete(key); }
      const conn = await openConnection(account, model);
      connections.set(key, conn);
      return conn;
    })();
    pending.set(key, task);
    try { return await task; } finally { pending.delete(key); }
  }

  function matchLane(conn, body) {
    const settings = settingsKey(body);
    const matches = [];
    for (const lane of conn.lanes.values()) {
      // Only idle, completed lanes are continuation candidates.
      if (lane.closed || lane.inFlight || !lane.previousResponseId) continue;
      if (lane.model !== body.model || lane.settings !== settings) continue;
      const context = lane.lastInput.concat(lane.lastOutput);
      if (context.length && prefixEqual(body.input, context)) matches.push(lane);
    }
    // Ambiguity (zero or several matching lanes) must never merge independent
    // sessions: fall back to a fresh lane and a full replay.
    return matches.length === 1 ? matches[0] : null;
  }

  function newLane(conn, body) {
    if (defaultLane) {
      // Single implicit default lane (no stream_id) for a sequential session.
      let lane = conn.lanes.get(null);
      if (!lane) { lane = makeLane(null); conn.lanes.set(null, lane); }
      lane.model = body.model;
      lane.settings = settingsKey(body);
      return lane;
    }
    if (conn.lanes.size >= MAX_LANES) {
      // evict the least-recently-used idle lane
      let oldest = null;
      for (const lane of conn.lanes.values()) if (!oldest || lane.lastUsed < oldest.lastUsed) oldest = lane;
      if (oldest) conn.lanes.delete(oldest.streamId);
    }
    let streamId;
    do { streamId = `s${nextLane++}`; } while (!STREAM_ID_RE.test(streamId) || conn.lanes.has(streamId));
    const lane = makeLane(streamId);
    lane.model = body.model;
    lane.settings = settingsKey(body);
    conn.lanes.set(streamId, lane);
    return lane;
  }

  function buildCreate(body, lane, { continuation }) {
    const create = { type: 'response.create', model: body.model, store: false };
    if (lane.streamId != null) create.stream_id = lane.streamId;
    // transport-specific fields are not used in WebSocket mode
    const { stream, background, ...rest } = body;
    Object.assign(create, rest);
    if (continuation && lane.previousResponseId) {
      create.previous_response_id = lane.previousResponseId;
      create.input = body.input.slice(lane.lastInput.concat(lane.lastOutput).length);
    } else {
      delete create.previous_response_id;
      create.input = body.input;
    }
    return create;
  }

  // Returns an async iterable of Responses events for one turn, plus diagnostics.
  // A busy default lane or a failed connection returns a fallback marker instead:
  // nothing has been sent upstream for this request at that point, so the caller
  // can safely serve it over the HTTP/2 + SSE transport without duplicating a
  // started generation.
  async function stream(body, { signal, accountId, rawInput } = {}) {
    const account = accountId ?? auth.store.state.activeAccount;
    const model = body.model;
    let conn;
    try { conn = await getConnection(account, model); }
    catch {
      log({ event: 'ws_fallback', reason: 'connect_failed' });
      return { fallback: true, reason: 'connect_failed' };
    }
    let lane = continuation ? matchLane(conn, body) : null;
    if (!lane) lane = newLane(conn, body);
    if (lane.inFlight) {
      // The default lane is shared and its server events are untagged, so two
      // concurrent requests on it would mix responses. Overflow to the caller
      // (HTTP/2 + SSE) instead of sharing the lane.
      log({ event: 'ws_fallback', reason: 'default_lane_busy' });
      return { fallback: true, reason: 'default_lane_busy' };
    }
    lane.lastUsed = now();
    lane.inFlight = true;
    const diagnostics = { transport: 'websocket', continuation: false, fullReplay: true, inputItemsSent: body.input.length, cachedTokens: undefined, connectionId: conn.id, streamId: lane.streamId, reused: false };
    async function* events() {
      let useContinuation = continuation && Boolean(lane.previousResponseId);
      diagnostics.reused = useContinuation;
      let attempt = 0;
      try {
        while (true) {
          attempt++;
          const create = buildCreate(body, lane, { continuation: useContinuation });
          diagnostics.continuation = useContinuation;
          diagnostics.fullReplay = !useContinuation;
          diagnostics.inputItemsSent = create.input.length;
          const toolTypes = Array.isArray(create.tools) ? create.tools.map(t => t?.type).filter(Boolean) : [];
          log({ event: 'ws_request', connectionId: conn.id, streamId: lane.streamId ?? undefined, continuation: diagnostics.continuation, fullReplay: diagnostics.fullReplay, inputItemsSent: diagnostics.inputItemsSent, attempt, createFields: Object.keys(create).sort().join(','), toolTypes: toolTypes.join(',') });
          conn.socket.send(JSON.stringify(create));
          let retryNotFound = false;
          let disconnected = false;
          while (true) {
            const { value, done } = await nextEvent(lane, signal);
            if (done) { disconnected = true; break; }
            if (value.type === 'error') {
              const c = value.code;
              // Only an explicit previous_response_not_found proves the create was
              // rejected before any generation. A disconnect cannot prove that, so it
              // is never auto-retried (the next client request reconnects + full-replays).
              if (c === 'previous_response_not_found' && attempt < 2) { retryNotFound = true; break; }
              if (c === 'websocket_disconnected') { disconnected = true; break; }
              yield value; return;
            }
            if (value.type === 'response.completed') {
              const resp = value.response;
              if (continuation) {
                lane.previousResponseId = resp?.id ?? null;
                lane.lastInput = body.input;
                lane.lastOutput = Array.isArray(resp?.output) ? resp.output : [];
              }
              diagnostics.cachedTokens = resp?.usage?.input_tokens_details?.cached_tokens;
              log({ event: 'ws_completed', connectionId: conn.id, streamId: lane.streamId, cachedTokens: diagnostics.cachedTokens, inputTokens: resp?.usage?.input_tokens, outputTokens: resp?.usage?.output_tokens });
              yield value; return;
            }
            if (value.type === 'response.failed' || value.type === 'response.incomplete') { yield value; return; }
            yield value;
          }
          if (retryNotFound && attempt < 2) {
            lane.previousResponseId = null;
            useContinuation = false;
            log({ event: 'ws_recover', connectionId: conn.id, streamId: lane.streamId, reason: 'previous_response_not_found' });
            continue;
          }
          if (disconnected) {
            yield { type: 'error', code: 'websocket_disconnected', message: 'connection lost', response: { error: { code: 'websocket_disconnected' } } };
          }
          return;
        }
      } finally {
        lane.inFlight = false;
        // Without the continuation flag a named lane can never be matched again;
        // release it so concurrent requests do not exhaust the lane budget.
        if (!continuation && lane.streamId != null) conn.lanes.delete(lane.streamId);
      }
    }
    return { events: events(), diagnostics };
  }

  function closeAccount(account) {
    for (const [key, conn] of [...connections.entries()]) {
      if (conn.account === account) { bridgeClose(conn); connections.delete(key); }
    }
  }
  function closeAll() {
    for (const conn of connections.values()) bridgeClose(conn);
    connections.clear();
  }

  return {
    stream,
    closeAccount,
    closeAll,
    health: () => ({
      enabled: true,
      endpoint: target.host,
      defaultLane,
      continuation,
      connections: connections.size,
      lanes: [...connections.values()].reduce((n, c) => n + c.lanes.size, 0)
    }),
    close: async () => {
      closed = true;
      for (const conn of connections.values()) bridgeClose(conn);
      connections.clear();
    }
  };
}
