import { fetch, EnvHttpProxyAgent, ProxyAgent, Agent } from 'undici';
import diagnosticsChannel from 'node:diagnostics_channel';

const DEFAULT_HOSTS = ['auth.openai.com', 'api.openai.com'];
const DEFAULT_KEEPALIVE_MS = 4_000;
const TRANSPORT = Symbol('bridgeTransportContext');

export function resolveTransportConfig(env = process.env) {
  const raw = Number(env.ZCODE_BRIDGE_KEEPALIVE_MS);
  const keepAliveMs = Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_KEEPALIVE_MS;
  return { keepAliveMs, http2: env.ZCODE_BRIDGE_HTTP2 === '1' };
}

function code(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(value) ? value : undefined;
}
function describeError(error) {
  const cause = error?.cause;
  const nested = cause && !cause.code && Array.isArray(cause.errors) ? cause.errors[0] : undefined;
  return {
    errorName: code(error?.name),
    errorCode: code(error?.code),
    causeCode: code(cause?.code) ?? code(cause?.name) ?? code(nested?.code) ?? code(nested?.name)
  };
}
function phaseFor(error) {
  const cause = error?.cause?.code ?? error?.cause?.name ?? error?.code;
  return typeof cause === 'string' && /^(?:UND_ERR_CONNECT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|CERT_|ERR_TLS|DEPTH_ZERO)/.test(cause) ? 'connect' : 'request';
}

function createConnectionTracker() {
  const sockets = new WeakMap();
  let nextId = 1;
  let sequence = 0;
  let last = null;
  const channels = {
    connected: diagnosticsChannel.channel('undici:client:connected'),
    connectError: diagnosticsChannel.channel('undici:client:connectError'),
    sendHeaders: diagnosticsChannel.channel('undici:client:sendHeaders')
  };
  const onConnected = event => {
    const socket = event?.socket;
    if (!socket) return;
    let record = sockets.get(socket);
    if (!record) {
      record = { id: `conn_${nextId++}`, alpn: socket.alpnProtocol || null, closeReason: null };
      sockets.set(socket, record);
      sequence++;
      socket.once?.('close', hadError => { record.closeReason = record.closeReason ?? (hadError ? 'socket_error' : 'closed'); });
      socket.on?.('error', error => { record.closeReason = code(error?.code) ?? code(error?.name) ?? 'socket_error'; });
    }
    last = record;
  };
  const onSendHeaders = event => {
    const record = event?.socket ? sockets.get(event.socket) : undefined;
    if (record) last = record;
  };
  const onConnectError = () => {};
  channels.connected.subscribe(onConnected);
  channels.connectError.subscribe(onConnectError);
  channels.sendHeaders.subscribe(onSendHeaders);
  return {
    get sequence() { return sequence; },
    get last() { return last; },
    get connectionsOpened() { return nextId - 1; },
    close() {
      channels.connected.unsubscribe(onConnected);
      channels.connectError.unsubscribe(onConnectError);
      channels.sendHeaders.unsubscribe(onSendHeaders);
    }
  };
}

export function createNetwork(proxyOrOptions = process.env.ZCODE_BRIDGE_PROXY, maybeOptions = {}) {
  const options = typeof proxyOrOptions === 'string' || proxyOrOptions == null
    ? { proxy: proxyOrOptions, ...maybeOptions }
    : { ...proxyOrOptions };
  const env = options.env ?? process.env;
  const config = resolveTransportConfig(env);
  const keepAliveMs = Number.isInteger(options.keepAliveMs) && options.keepAliveMs > 0 ? options.keepAliveMs : config.keepAliveMs;
  const http2 = typeof options.http2 === 'boolean' ? options.http2 : config.http2;
  const allowHosts = Array.isArray(options.allowHosts) ? options.allowHosts : DEFAULT_HOSTS;
  const allowPort = options.allowPort === true;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const proxy = options.proxy ?? env.ZCODE_BRIDGE_PROXY;
  const usesEnvProxy = !proxy && Boolean(env.HTTPS_PROXY || env.HTTP_PROXY || env.https_proxy || env.http_proxy);
  const dispatcherOptions = {
    keepAliveTimeout: keepAliveMs,
    keepAliveMaxTimeout: Math.max(600_000, keepAliveMs),
    allowH2: http2,
    ...(options.tls ? { connect: { ...options.tls } } : {})
  };
  const dispatcher = proxy
    ? new ProxyAgent({ uri: proxy, ...dispatcherOptions, ...(options.tls ? { requestTls: { ...options.tls } } : {}) })
    : usesEnvProxy
      ? new EnvHttpProxyAgent(dispatcherOptions)
      : new Agent(dispatcherOptions);
  const tracker = createConnectionTracker();
  const responses = new WeakMap();
  let closed = false;

  const network = async (url, init = {}) => {
    const target = new URL(url);
    if (target.protocol !== 'https:' || !allowHosts.includes(target.hostname) || (!allowPort && target.port) || target.username || target.password) {
      throw new Error('拒绝非 OpenAI 官方上游地址。');
    }
    const context = {
      phase: 'request',
      startedAt: Date.now(),
      sequenceBefore: tracker.sequence,
      alpn: null,
      connectionId: null,
      reused: null,
      httpVersion: null,
      logged: false
    };
    try {
      const response = await fetch(target, { ...init, dispatcher, redirect: 'error' });
      const connection = tracker.last;
      context.phase = 'headers';
      context.alpn = connection?.alpn ?? null;
      context.connectionId = connection?.id ?? null;
      context.reused = tracker.sequence === context.sequenceBefore ? (connection ? true : null) : false;
      context.httpVersion = context.alpn === 'h2' ? '2.0' : context.alpn === 'http/1.1' ? '1.1' : null;
      responses.set(response, context);
      log({
        event: 'transport_response',
        phase: 'headers',
        status: response.status,
        durationMs: Date.now() - context.startedAt,
        alpn: context.alpn,
        connectionId: context.connectionId,
        reused: context.reused,
        httpVersion: context.httpVersion,
        closeReason: connection?.closeReason ?? undefined
      });
      return response;
    } catch (error) {
      context.phase = phaseFor(error);
      context.alpn = tracker.last?.alpn ?? null;
      context.connectionId = tracker.last?.id ?? null;
      context.reused = tracker.sequence === context.sequenceBefore ? (tracker.last ? true : null) : false;
      context.httpVersion = context.alpn === 'h2' ? '2.0' : context.alpn === 'http/1.1' ? '1.1' : null;
      context.logged = true;
      error[TRANSPORT] = context;
      log({
        event: 'transport_error',
        phase: context.phase,
        durationMs: Date.now() - context.startedAt,
        ...describeError(error),
        alpn: context.alpn,
        connectionId: context.connectionId,
        reused: context.reused,
        httpVersion: context.httpVersion,
        closeReason: tracker.last?.closeReason ?? undefined
      });
      throw error;
    }
  };

  network.config = { keepAliveMs, http2, dispatcher: proxy ? 'proxy' : usesEnvProxy ? 'env-proxy' : 'agent' };
  network.transportFor = value => responses.get(value) ?? value?.[TRANSPORT] ?? null;
  network.setPhase = (context, phase) => { if (context) context.phase = phase; };
  network.logTransportError = (error, context, fallbackPhase = 'stream') => {
    const current = context ?? error?.[TRANSPORT];
    if (!current || current.logged) return;
    current.logged = true;
    current.phase = current.phase === 'headers' ? fallbackPhase : current.phase;
    log({
      event: 'transport_error',
      phase: current.phase,
      durationMs: Date.now() - current.startedAt,
      ...describeError(error),
      alpn: current.alpn,
      connectionId: current.connectionId,
      reused: current.reused,
      httpVersion: current.httpVersion,
      closeReason: tracker.last?.closeReason ?? undefined
    });
  };
  network.health = () => ({
    keepAliveMs,
    http2,
    dispatcher: network.config.dispatcher,
    connectionsOpened: tracker.connectionsOpened,
    lastAlpn: tracker.last?.alpn ?? null,
    lastConnectionId: tracker.last?.id ?? null
  });
  network.close = async () => {
    if (closed) return;
    closed = true;
    tracker.close();
    await dispatcher.close?.().catch?.(() => {});
  };
  return network;
}

export class BridgeError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export function safeError(error) {
  if (error instanceof BridgeError) return { status: error.status, code: error.code, message: error.message };
  return { status: 502, code: 'bridge_error', message: 'Bridge transport error.' };
}
export async function upstreamError(response) {
  let code = 'upstream_error';
  try { const body = await response.json(); code = body.error?.code || (typeof body.error === 'string' ? body.error : code); } catch {}
  // Never surface upstream bodies: they can contain request content or credentials.
  code = /^[a-zA-Z0-9_.-]{1,100}$/.test(code) ? code : 'upstream_error';
  const help = response.status === 401 ? '授权已失效，请重新登录。' : response.status === 403 ? '账号未获准使用此功能或模型，请在 ChatGPT 设置中检查应用授权。' : response.status === 429 ? '额度或速率限制，请稍后重试，并检查 ChatGPT 用量。' : 'OpenAI 拒绝了请求，请检查模型及兼容性。';
  return new BridgeError(response.status >= 400 && response.status < 600 ? response.status : 502, code, `${help}（${code}）`);
}
