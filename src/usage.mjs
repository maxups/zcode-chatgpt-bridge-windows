import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const METRICS = [
  ['inputTokens', 'input_tokens'],
  ['cachedTokens', 'cached_tokens'],
  ['outputTokens', 'output_tokens'],
  ['reasoningTokens', 'reasoning_tokens']
];
const WINDOWS = [
  { id: '5h', ms: 5 * 60 * 60 * 1000 },
  { id: '24h', ms: 24 * 60 * 60 * 1000 },
  { id: '7d', ms: 7 * 24 * 60 * 60 * 1000 }
];
function text(value, max = 200) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Whitelist only the fields this feature is allowed to persist. */
function sanitize(entry) {
  const out = {};
  const ts = typeof entry?.ts === 'string' ? Date.parse(entry.ts) : NaN;
  out.ts = new Date(Number.isFinite(ts) ? ts : Date.now()).toISOString();
  for (const key of ['model', 'reasoningEffort']) {
    const value = text(entry?.[key]);
    if (value) out[key] = value;
  }
  const errorCode = text(entry?.errorCode, 100);
  if (errorCode && /^[a-zA-Z0-9_.-]{1,100}$/.test(errorCode)) out.errorCode = errorCode;
  if (entry?.mode === 'foreground' || entry?.mode === 'background') out.mode = entry.mode;
  if (entry?.transport === 'http' || entry?.transport === 'websocket') out.transport = entry.transport;
  for (const key of ['inputTokens', 'cachedTokens', 'outputTokens', 'reasoningTokens', 'durationMs']) {
    const value = entry?.[key];
    if (Number.isFinite(value) && value >= 0) out[key] = Math.trunc(value);
  }
  const status = entry?.httpStatus;
  if (Number.isInteger(status) && status >= 100 && status <= 599) out.httpStatus = status;
  if (entry?.quotaExceeded === true) out.quotaExceeded = true;

  // Cache diagnostics: hashes and sizes only, never request content.
  const HEX = /^[a-f0-9]+$/;
  const hexField = (key, length) => {
    const value = entry?.[key];
    if (typeof value === 'string' && HEX.test(value) && value.length === length) out[key] = value;
    else if (value === null && (key === 'rawCacheKeyHash' || key === 'upstreamCacheKeyHash')) out[key] = null;
  };
  for (const key of ['sessionHash', 'instructionsHash', 'rawInstructionsHash', 'toolsHash', 'rawToolsHash', 'toolNamesHash', 'rawToolNamesHash', 'rawCacheKeyHash', 'upstreamCacheKeyHash', 'serializedInstructionsHash', 'rawSerializedInstructionsHash', 'serializedToolsHash', 'rawSerializedToolsHash', 'toolCompositionHash', 'rawToolCompositionHash', 'toolOrderHash', 'toolSchemasHash', 'rawToolSchemasHash']) hexField(key, 64);
  const hashArray = (key, length) => {
    const value = entry?.[key];
    if (!Array.isArray(value)) return;
    const filtered = value.filter((item) => typeof item === 'string' && HEX.test(item) && item.length === length);
    if (filtered.length === value.length) out[key] = filtered;
  };
  hashArray('inputHashes', 32);
  hashArray('rawInputHashes', 32);
  hashArray('serializedInputHashes', 32);
  hashArray('rawSerializedInputHashes', 32);
  const kindArray = (key) => {
    const value = entry?.[key];
    if (!Array.isArray(value)) return;
    const filtered = value.filter((item) => typeof item === 'string' && /^[a-zA-Z0-9_:.-]{1,64}$/.test(item));
    if (filtered.length === value.length && filtered.length <= 4096) out[key] = filtered;
  };
  kindArray('inputItemKinds');
  kindArray('rawInputItemKinds');
  for (const key of ['instructionsBytes', 'toolsBytes', 'inputBytes', 'historyPrependedCount', 'cacheWriteTokens', 'cacheWriteTtl30mTokens', 'cacheWriteTtl12hTokens', 'comparisonReusableTokens', 'cacheMissedTokens']) {
    const value = entry?.[key];
    if (Number.isInteger(value) && value >= 0) out[key] = value;
  }
  for (const key of ['commonPrefixItems', 'firstChangedItemIndex']) {
    const value = entry?.[key];
    if (value === null) out[key] = null;
    else if (Number.isInteger(value) && value >= 0) out[key] = value;
  }
  for (const key of ['rawCacheKeyPresent', 'upstreamCacheKeyPresent', 'previousResponseIdPresent', 'instructionsChanged', 'toolsChanged', 'toolNamesChanged', 'cacheKeyInjected', 'cacheDiagnosticsRequested', 'cacheDiagnosticsRejected']) {
    if (typeof entry?.[key] === 'boolean') out[key] = entry[key];
  }
  for (const key of ['cacheDiagnosticType', 'cacheDiagnosticReason']) {
    const value = entry?.[key];
    if (typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value)) out[key] = value;
  }
  const toolChoiceType = entry?.toolChoiceType;
  if (toolChoiceType === null) out.toolChoiceType = null;
  else if (typeof toolChoiceType === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(toolChoiceType)) out.toolChoiceType = toolChoiceType;
  if (entry?.parallelToolCalls === null || typeof entry?.parallelToolCalls === 'boolean') out.parallelToolCalls = entry.parallelToolCalls;
  if (Array.isArray(entry?.omittedFields)) {
    const fields = entry.omittedFields.filter((field) => typeof field === 'string' && /^[a-zA-Z0-9_]{1,64}$/.test(field));
    if (fields.length === entry.omittedFields.length && fields.length <= 64) out.omittedFields = fields;
  }
  return out;
}

function addMetric(totals, coverage, key, value) {
  if (!Number.isFinite(value)) return;
  totals[key] = (totals[key] ?? 0) + value;
  coverage[key] = (coverage[key] ?? 0) + 1;
}

function aggregate(entries) {
  const totals = {};
  const coverage = {};
  let completed = 0;
  let failed = 0;
  let cancelled = 0;
  let quotaExceeded = 0;
  const models = new Map();
  for (const entry of entries) {
    if (entry.errorCode === 'cancelled') cancelled++;
    else if (entry.errorCode) failed++;
    else completed++;
    if (entry.quotaExceeded) quotaExceeded++;
    for (const [field] of METRICS) addMetric(totals, coverage, field, entry[field]);
    const key = entry.model || 'unknown';
    let row = models.get(key);
    if (!row) { row = { model: key, requests: 0, completed: 0, failed: 0, cancelled: 0, totals: {}, coverage: {} }; models.set(key, row); }
    row.requests++;
    if (entry.errorCode === 'cancelled') row.cancelled++;
    else if (entry.errorCode) row.failed++;
    else row.completed++;
    for (const [field] of METRICS) addMetric(row.totals, row.coverage, field, entry[field]);
  }
  return {
    requests: entries.length,
    completed,
    failed,
    cancelled,
    quotaExceeded,
    totals,
    coverage,
    byModel: [...models.values()].sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model))
  };
}

export class UsageLog {
  constructor(dir) {
    this.path = join(dir, 'usage.jsonl');
    this.queue = Promise.resolve();
  }

  record(entry) {
    const line = JSON.stringify(sanitize(entry)) + '\n';
    this.queue = this.queue.catch(() => {}).then(() => appendFile(this.path, line, { mode: 0o600 }));
    return this.queue;
  }

  async summary(now = Date.now()) {
    let raw = '';
    try { raw = await readFile(this.path, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const entries = [];
    let malformedLines = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object' || !Number.isFinite(Date.parse(parsed.ts))) throw new Error('invalid entry');
        entries.push(parsed);
      } catch { malformedLines++; }
    }
    const windows = WINDOWS.map(({ id, ms }) => {
      const since = now - ms;
      const selected = entries.filter((entry) => Date.parse(entry.ts) >= since);
      return { id, since: new Date(since).toISOString(), until: new Date(now).toISOString(), ...aggregate(selected) };
    });
    return { generatedAt: new Date(now).toISOString(), windows, malformedLines, note: 'Local token statistics; not remaining subscription quota.' };
  }
}
