import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

// Only structured transport metadata is stored. Authorization tokens, request
// bodies, response bodies and provider messages are never accepted here.
const EVENTS = new Set(['transport_response', 'transport_error', 'ws_connected', 'ws_disconnected', 'ws_request', 'ws_completed', 'ws_recover', 'ws_event', 'ws_error_unrouted', 'ws_fallback']);
const PHASES = new Set(['connect', 'request', 'headers', 'stream', 'client']);
const CODE = /^[a-zA-Z0-9_.:-]{1,100}$/;
const CONNECTION = /^(?:conn|ws)_[0-9]{1,9}$/;
const STREAM = /^[a-zA-Z0-9_.-]{1,256}$/;
const FIELDLIST = /^[a-zA-Z0-9_,.-]{1,500}$/;
const REASON = /^[\x20-\x7E]{1,120}$/;
const ALPN = new Set(['h2', 'http/1.1', 'http/1.0']);
function text(value, pattern = CODE) {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}
function uint(value) {
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function sanitize(entry) {
  const out = {};
  const ts = typeof entry?.ts === 'string' ? Date.parse(entry.ts) : NaN;
  out.ts = new Date(Number.isFinite(ts) ? ts : Date.now()).toISOString();
  if (EVENTS.has(entry?.event)) out.event = entry.event;
  if (PHASES.has(entry?.phase)) out.phase = entry.phase;
  if (Number.isInteger(entry?.status) && entry.status >= 100 && entry.status <= 599) out.status = entry.status;
  if (Number.isInteger(entry?.durationMs) && entry.durationMs >= 0) out.durationMs = entry.durationMs;
  for (const key of ['errorName', 'errorCode', 'causeCode', 'closeReason', 'reason', 'model', 'eventType']) {
    const value = text(entry?.[key]);
    if (value) out[key] = value;
  }
  const closeReason = text(entry?.closeReason, REASON);
  if (closeReason) out.closeReason = closeReason;
  if (Number.isInteger(entry?.closeCode) && entry.closeCode >= 0 && entry.closeCode <= 65535) out.closeCode = entry.closeCode;
  if (entry?.initiatedBy === 'bridge' || entry?.initiatedBy === 'server') out.initiatedBy = entry.initiatedBy;
  for (const key of ['createFields', 'toolTypes']) {
    const value = text(entry?.[key], FIELDLIST);
    if (value) out[key] = value;
  }
  if (ALPN.has(entry?.alpn)) out.alpn = entry.alpn;
  const connectionId = text(entry?.connectionId, CONNECTION);
  if (connectionId) out.connectionId = connectionId;
  const streamId = text(entry?.streamId, STREAM);
  if (streamId) out.streamId = streamId;
  for (const key of ['reused', 'continuation', 'fullReplay']) if (typeof entry?.[key] === 'boolean') out[key] = entry[key];
  for (const key of ['inputItemsSent', 'cachedTokens', 'inputTokens', 'outputTokens', 'attempt']) {
    const value = uint(entry?.[key]);
    if (value !== undefined) out[key] = value;
  }
  if (entry?.httpVersion === '2.0' || entry?.httpVersion === '1.1') out.httpVersion = entry.httpVersion;
  return out;
}

export class TransportLog {
  constructor(dir) {
    this.path = join(dir, 'transport.jsonl');
    this.queue = Promise.resolve();
    this.ready = mkdir(dir, { recursive: true, mode: 0o700 });
  }

  record(entry) {
    const line = JSON.stringify(sanitize(entry)) + '\n';
    this.queue = this.queue.catch(() => {}).then(() => this.ready).then(() => appendFile(this.path, line, { mode: 0o600 }));
    return this.queue;
  }

  async flush() {
    await this.queue.catch(() => {});
  }
}
