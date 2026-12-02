import { createHmac, randomBytes } from 'node:crypto';
import { readFile, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';

const KEY_FILE = 'diagnostics.key';
const ITEM_HASH_LEN = 32;

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export async function loadDiagnosticsKey(dir) {
  const path = join(dir, KEY_FILE);
  try {
    const raw = (await readFile(path, 'utf8')).trim();
    if (/^[a-f0-9]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const key = randomBytes(32);
  await writeFile(path, key.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  try { await chmod(path, 0o600); } catch { /* Windows: mode is a no-op */ }
  return key;
}

export function createDiagnostics(key) {
  const hmac = (data) => createHmac('sha256', key).update(data).digest('hex');
  const hashJson = (value) => hmac(canonical(value));
  const hashString = (value) => hmac(String(value));
  const itemHash = (item) => hashJson(item).slice(0, ITEM_HASH_LEN);
  const inputHashes = (items) => (Array.isArray(items) ? items : []).map(itemHash);

  function toolNames(tools) {
    const names = [];
    const walk = (list) => {
      if (!Array.isArray(list)) return;
      for (const tool of list) {
        if (!tool || typeof tool !== 'object') continue;
        if (typeof tool.name === 'string') names.push(tool.name);
        if (Array.isArray(tool.tools)) walk(tool.tools);
      }
    };
    walk(tools);
    return names;
  }

  function sessionHash(request) {
    const candidate = request?.prompt_cache_key ?? request?.conversation ?? request?.metadata?.session_id ?? null;
    if (candidate !== null && candidate !== undefined) return hashString(candidate);
    const first = Array.isArray(request?.input) ? request.input[0] : request?.input;
    return hashJson({ instructions: request?.instructions ?? null, first: first ?? null });
  }

  function comparePrefix(previous, current) {
    if (!Array.isArray(previous)) return { commonPrefixItems: null, firstChangedItemIndex: null };
    let index = 0;
    while (index < previous.length && index < current.length && previous[index] === current[index]) index++;
    const changed = index < previous.length || index < current.length;
    return { commonPrefixItems: index, firstChangedItemIndex: changed ? index : null };
  }

  function bytes(value) {
    if (value === undefined || value === null) return 0;
    return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value));
  }

  const serializedHash = (value) => hmac(JSON.stringify(value ?? null));
  const serializedInputHashes = (items) => (Array.isArray(items) ? items : []).map((item) => hmac(JSON.stringify(item)).slice(0, ITEM_HASH_LEN));
  const itemKinds = (items) => (Array.isArray(items) ? items : []).map((item) => {
    const type = item?.type ?? 'message';
    const role = item?.role ?? '';
    return role ? `${type}:${role}` : String(type);
  });
  function toolSchemas(tools) {
    const strip = (list) => (Array.isArray(list) ? list : []).map((tool) => {
      if (!tool || typeof tool !== 'object') return tool;
      const copy = { ...tool };
      delete copy.name;
      if (Array.isArray(copy.tools)) copy.tools = strip(copy.tools);
      return copy;
    });
    return strip(tools);
  }
  function schemaHashes(tools) {
    const out = [];
    const walk = (list) => {
      for (const tool of Array.isArray(list) ? list : []) {
        if (!tool || typeof tool !== 'object') continue;
        if (Array.isArray(tool.tools)) walk(tool.tools);
        else { const copy = { ...tool }; delete copy.name; out.push(hashJson(copy)); }
      }
    };
    walk(tools);
    return out.sort();
  }

  function build({ raw, body, omitted, historyCount, previousInputHashes }) {
    const rawInputHashes = inputHashes(raw?.input);
    const normalizedInputHashes = inputHashes(body?.input);
    const rawToolsHash = hashJson(raw?.tools ?? null);
    const toolsHash = hashJson(body?.tools ?? null);
    const rawToolNamesHash = hashJson(toolNames(raw?.tools));
    const toolNamesHash = hashJson(toolNames(body?.tools));
    const rawInstructionsHash = hashJson(raw?.instructions ?? null);
    const instructionsHash = hashJson(body?.instructions ?? null);
    const prefix = comparePrefix(previousInputHashes, normalizedInputHashes);
    const rawCacheKeyPresent = raw?.prompt_cache_key !== undefined && raw?.prompt_cache_key !== null;
    const upstreamCacheKeyPresent = body?.prompt_cache_key !== undefined && body?.prompt_cache_key !== null;
    const toolChoice = body?.tool_choice;
    return {
      sessionHash: sessionHash(raw),
      instructionsHash,
      rawInstructionsHash,
      instructionsChanged: rawInstructionsHash !== instructionsHash,
      instructionsBytes: bytes(body?.instructions),
      toolsHash,
      rawToolsHash,
      toolsChanged: rawToolsHash !== toolsHash,
      toolsBytes: bytes(body?.tools),
      toolNamesHash,
      rawToolNamesHash,
      toolNamesChanged: rawToolNamesHash !== toolNamesHash,
      inputHashes: normalizedInputHashes,
      rawInputHashes,
      inputBytes: bytes(body?.input),
      commonPrefixItems: prefix.commonPrefixItems,
      firstChangedItemIndex: prefix.firstChangedItemIndex,
      rawCacheKeyPresent,
      rawCacheKeyHash: rawCacheKeyPresent ? hashString(raw.prompt_cache_key) : null,
      upstreamCacheKeyPresent,
      upstreamCacheKeyHash: upstreamCacheKeyPresent ? hashString(body.prompt_cache_key) : null,
      previousResponseIdPresent: raw?.previous_response_id !== undefined && raw?.previous_response_id !== null,
      historyPrependedCount: historyCount,
      toolChoiceType: typeof toolChoice === 'string' ? toolChoice : (toolChoice && typeof toolChoice === 'object' ? toolChoice.type ?? null : null),
      parallelToolCalls: body?.parallel_tool_calls ?? null,
      serializedInstructionsHash: serializedHash(body?.instructions),
      rawSerializedInstructionsHash: serializedHash(raw?.instructions),
      serializedToolsHash: serializedHash(body?.tools),
      rawSerializedToolsHash: serializedHash(raw?.tools),
      serializedInputHashes: serializedInputHashes(body?.input),
      rawSerializedInputHashes: serializedInputHashes(raw?.input),
      inputItemKinds: itemKinds(body?.input),
      rawInputItemKinds: itemKinds(raw?.input),
      toolCompositionHash: hashJson([...toolNames(body?.tools)].sort()),
      rawToolCompositionHash: hashJson([...toolNames(raw?.tools)].sort()),
      toolOrderHash: toolNamesHash,
      toolSchemasHash: hashJson(schemaHashes(body?.tools)),
      rawToolSchemasHash: hashJson(schemaHashes(raw?.tools)),
      omittedFields: Array.isArray(omitted) ? [...omitted] : []
    };
  }

  return { hmac, hashJson, hashString, inputHashes, sessionHash, comparePrefix, build };
}
