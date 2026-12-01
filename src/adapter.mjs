import { BridgeError } from './network.mjs';

const OMIT = new Set(['background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation', 'multi_agent', 'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature', 'top_logprobs', 'top_p', 'truncation', 'user', 'previous_response_id', 'stream_options']);
const ALLOW = new Set(['model', 'input', 'instructions', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning', 'text', 'include', 'service_tier', 'prompt_cache_key']);
const BRIDGE_NAMESPACE = 'zcode_bridge';
export function normalizeRequest(request, history = []) {
  if (!request || typeof request !== 'object' || Array.isArray(request) || typeof request.model !== 'string' || !request.model.trim()) throw new BridgeError(400, 'invalid_request', '请求必须包含 model。');
  const body = {}; const omitted = [];
  for (const [key, value] of Object.entries(request)) {
    if (OMIT.has(key)) { omitted.push(key); continue; }
    if (ALLOW.has(key)) body[key] = structuredClone(value);
  }
  body.input = [...structuredClone(history), ...(typeof request.input === 'string' ? [{ role: 'user', content: request.input }] : Array.isArray(request.input) ? structuredClone(request.input) : [])];
  if (!body.input.length) throw new BridgeError(400, 'input_required', 'input 不能为空。');
  body.input = body.input.map(item => {
    if (item?.role === 'system') return { ...item, role: 'developer' };
    if (item?.type === 'item_reference') throw new BridgeError(400, 'item_reference_unsupported', '订阅通道需要完整历史，不能使用 item_reference。请新建会话。');
    return item;
  });
  const flatNames = new Set();
  const convertTool = tool => {
    if (!tool || !['function', 'custom', 'namespace', 'web_search'].includes(tool.type)) throw new BridgeError(400, 'unsupported_tool', `订阅通道不支持工具类型：${String(tool?.type).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)}。请禁用该服务端工具，改用 ZCode 本地工具。`);
    if (tool.type === 'namespace') {
      if (!Array.isArray(tool.tools) || tool.tools.some(t => !['function', 'custom'].includes(t.type))) throw new BridgeError(400, 'unsupported_tool', 'namespace 仅支持 function/custom 工具。');
      return { ...tool, tools: tool.tools.map(t => { const x = { ...t }; delete x.defer_loading; delete x.allowed_callers; return x; }) };
    }
    const x = { ...tool }; delete x.defer_loading; delete x.allowed_callers;
    return x;
  };
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw new BridgeError(400, 'invalid_tools', 'tools 必须是数组。');
    const tools = body.tools.map(convertTool);
    const flat = tools.filter(t => ['function', 'custom'].includes(t.type));
    flat.forEach(t => flatNames.add(t.name));
    if (tools.some(t => t.type === 'namespace' && t.name === BRIDGE_NAMESPACE)) throw new BridgeError(400, 'namespace_collision', '工具命名空间与桥接保留名称冲突。');
    body.tools = [...tools.filter(t => !['function', 'custom'].includes(t.type)), ...(flat.length ? [{ type: 'namespace', name: BRIDGE_NAMESPACE, description: 'Tools executed locally by ZCode in the current workspace.', tools: flat }] : [])];
  }
  body.input = body.input.map(item => ['function_call', 'custom_tool_call'].includes(item?.type) && !item.namespace && flatNames.has(item.name) ? { ...item, namespace: BRIDGE_NAMESPACE } : item);
  if (body.tool_choice && typeof body.tool_choice === 'object' && ['function', 'custom'].includes(body.tool_choice.type)) {
    // The plan route rejects tool_choice.namespace. Narrow the callable tool set
    // and require one call instead, preserving the semantics of a forced tool.
    const choice = body.tool_choice; let matches = 0;
    body.tools = (body.tools || []).flatMap(tool => {
      if (tool.type !== 'namespace') return [];
      const selected = tool.tools.filter(child => child.type === choice.type && (child.name === choice.name || `${tool.name}.${child.name}` === choice.name) && (!choice.namespace || tool.name === choice.namespace));
      matches += selected.length; return selected.length ? [{ ...tool, tools: selected }] : [];
    });
    if (matches !== 1) throw new BridgeError(400, 'forced_tool_ambiguous', '指定工具不存在或名称不唯一。');
    body.tool_choice = 'required'; body.parallel_tool_calls = false;
  }
  // Preserve encrypted reasoning items when the client resubmits full history.
  body.include = [...new Set([...(Array.isArray(body.include) ? body.include : []), 'reasoning.encrypted_content'])];
  body.store = false; body.stream = true;
  return { body, omitted };
}

export class HistoryCache {
  constructor({ maxBytes = 64 * 1024 * 1024, ttl = 6 * 60 * 60_000, clock = () => Date.now() } = {}) { this.entries = new Map(); this.bytes = 0; this.maxBytes = maxBytes; this.ttl = ttl; this.clock = clock; }
  key(account, id) { return `${account}:${id}`; }
  get(account, id) {
    if (!id) return [];
    const value = this.entries.get(this.key(account, id));
    if (!value || value.expires < this.clock()) throw new BridgeError(409, 'history_expired', '本地续接历史已过期或服务已重启。请在 ZCode 新建会话，或由客户端重发完整历史；本次请求未发送。');
    return structuredClone(value.items);
  }
  set(account, id, input, output) {
    if (!id) return;
    const items = [...input, ...output]; const bytes = Buffer.byteLength(JSON.stringify(items));
    if (bytes > this.maxBytes) throw new BridgeError(413, 'history_too_large', '本地续接历史超出内存上限。请压缩上下文或新建会话。');
    const key = this.key(account, id);
    if (this.entries.has(key)) { this.bytes -= this.entries.get(key).bytes; this.entries.delete(key); }
    for (const [k, v] of this.entries) if (v.expires < this.clock()) { this.bytes -= v.bytes; this.entries.delete(k); }
    while (this.bytes + bytes > this.maxBytes && this.entries.size) { const [k, v] = this.entries.entries().next().value; this.bytes -= v.bytes; this.entries.delete(k); }
    this.entries.set(key, { items: structuredClone(items), bytes, expires: this.clock() + this.ttl }); this.bytes += bytes;
  }
  clear() { this.entries.clear(); this.bytes = 0; }
}

export async function* sseEvents(stream) {
  const decoder = new TextDecoder(); let buffer = '';
  for await (const chunk of stream) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    if (buffer.length > 16 * 1024 * 1024) throw new BridgeError(502, 'sse_frame_too_large', '上游事件过大。');
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, match.index); buffer = buffer.slice(match.index + match[0].length);
      const data = frame.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      let value; try { value = JSON.parse(data); } catch { throw new BridgeError(502, 'sse_invalid_json', '上游返回了无效的流式事件。'); }
      yield value;
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) throw new BridgeError(502, 'sse_truncated', '上游事件未完整结束，请重试。');
}
