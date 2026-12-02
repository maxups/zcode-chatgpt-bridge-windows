// Responses WebSocket continuation prototype (opt-in via ZCODE_BRIDGE_WEBSOCKET=1).
// Documented protocol: https://developers.openai.com/api/docs/guides/websocket-mode
// SIWC supports connection-local continuation only (preview-limitations). store=false.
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
      dead: false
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
    socket.addEventListener?.('close', () => onDead(conn, 'closed'));
    socket.addEventListener?.('error', () => onDead(conn, 'socket_error'));
    log({ event: 'ws_connected', connectionId: conn.id, account, model });
    return conn;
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
    const lane = findLaneByStream(conn, streamId);
    if (lane) push(lane, event);
  }

  function findLaneByStream(conn, streamId) {
    if (streamId == null) {
      // default lane: the single lane without an explicit stream id, if any
      for (const lane of conn.lanes.values()) if (lane.streamId == null) return lane;
      return null;
    }
    return conn.lanes.get(streamId) ?? null;
  }

  function onDead(conn, reason) {
    if (conn.dead) return;
    conn.dead = true;
    conn.ready = false;
    for (const lane of conn.lanes.values()) {
      lane.previousResponseId = null; // connection-local cache is gone
      lane.closed = true;
      push(lane, { type: 'error', code: 'websocket_disconnected', message: reason, response: { error: { code: 'websocket_disconnected' } } });
    }
    log({ event: 'ws_disconnected', connectionId: conn.id, reason });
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
      if (stale) { try { stale.socket.close?.(); } catch {} connections.delete(key); }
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
    const create = { type: 'response.create', stream_id: lane.streamId, model: body.model, store: false };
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
  function stream(body, { signal, accountId, rawInput } = {}) {
    const account = accountId ?? auth.store.state.activeAccount;
    const model = body.model;
    const diagnostics = { transport: 'websocket', continuation: false, fullReplay: true, inputItemsSent: body.input.length, cachedTokens: undefined, connectionId: null, streamId: null, reused: false };
    async function* events() {
      let conn = await getConnection(account, model);
      diagnostics.connectionId = conn.id;
      let lane = matchLane(conn, body);
      let continuation = Boolean(lane && lane.previousResponseId);
      if (!lane) lane = newLane(conn, body);
      lane.lastUsed = now();
      lane.inFlight = true;
      diagnostics.streamId = lane.streamId;
      diagnostics.reused = continuation;
      let attempt = 0;
      try {
        while (true) {
          attempt++;
          const create = buildCreate(body, lane, { continuation });
          diagnostics.continuation = continuation && Boolean(lane.previousResponseId);
          diagnostics.fullReplay = !diagnostics.continuation;
          diagnostics.inputItemsSent = create.input.length;
          log({ event: 'ws_request', connectionId: conn.id, streamId: lane.streamId, continuation: diagnostics.continuation, fullReplay: diagnostics.fullReplay, inputItemsSent: diagnostics.inputItemsSent, attempt });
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
              lane.previousResponseId = resp?.id ?? null;
              lane.lastInput = body.input;
              lane.lastOutput = Array.isArray(resp?.output) ? resp.output : [];
              diagnostics.cachedTokens = resp?.usage?.input_tokens_details?.cached_tokens;
              log({ event: 'ws_completed', connectionId: conn.id, streamId: lane.streamId, cachedTokens: diagnostics.cachedTokens, inputTokens: resp?.usage?.input_tokens, outputTokens: resp?.usage?.output_tokens });
              yield value; return;
            }
            if (value.type === 'response.failed' || value.type === 'response.incomplete') { yield value; return; }
            yield value;
          }
          if (retryNotFound && attempt < 2) {
            lane.previousResponseId = null;
            continuation = false;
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
      }
    }
    return { events: events(), diagnostics };
  }

  function closeAccount(account) {
    for (const [key, conn] of [...connections.entries()]) {
      if (conn.account === account) { try { conn.socket.close?.(); } catch {} connections.delete(key); }
    }
  }
  function closeAll() {
    for (const conn of connections.values()) { try { conn.socket.close?.(); } catch {} }
    connections.clear();
  }

  return {
    stream,
    closeAccount,
    closeAll,
    health: () => ({
      enabled: true,
      endpoint: target.host,
      connections: connections.size,
      lanes: [...connections.values()].reduce((n, c) => n + c.lanes.size, 0)
    }),
    close: async () => {
      closed = true;
      for (const conn of connections.values()) { try { conn.socket.close?.(); } catch {} }
      connections.clear();
    }
  };
}
