import { loadStore } from '../src/store.mjs';
const store = await loadStore(); const base = `http://127.0.0.1:${store.state.port}`;
const admin = await fetch(`${base}/api/models`, { headers: { authorization: `Bearer ${store.state.managementKey}` } });
if (!admin.ok) throw new Error('请先完成授权，并确认模型目录可用。');
const { models } = await admin.json(); const model = process.argv[2] || models[0]?.id;
if (!model || !models.some(m => m.id === model)) throw new Error('请选择账号目录中可用的模型。');
async function infer(body) {
  const response = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${store.state.localApiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, stream: false, reasoning: { effort: 'low' }, ...body }), signal: AbortSignal.timeout(120_000) });
  const result = await response.json(); if (!response.ok) throw new Error(JSON.stringify(result)); return result;
}
const text = r => r.output.filter(i => i.type === 'message').flatMap(i => i.content || []).filter(c => c.type === 'output_text').map(c => c.text).join('');
const first = await infer({ input: 'Reply with exactly BRIDGE_OK and nothing else.' });
if (text(first).trim() !== 'BRIDGE_OK') throw new Error('文本验证未得到预期回复。');
console.log('PASS: real text inference completed');
const tools = [{ type: 'function', name: 'bridge_probe', description: 'A local integration test. Echo the provided integer.', parameters: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'], additionalProperties: false }, strict: true }];
const second = await infer({ input: 'Call bridge_probe with value 17. After the tool result, reply exactly TOOL_OK_17.', tools, tool_choice: { type: 'function', name: 'bridge_probe' } });
const call = second.output.find(i => i.type === 'function_call');
if (!call || call.name !== 'bridge_probe' || JSON.parse(call.arguments).value !== 17) throw new Error('工具调用验证失败。');
console.log('PASS: real local function call returned');
const third = await infer({ previous_response_id: second.id, input: [{ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify({ value: 17 }) }], tools, tool_choice: 'auto' });
if (!text(third).includes('TOOL_OK_17')) throw new Error('工具结果与历史续接验证失败。');
console.log(JSON.stringify({ verifiedAt: new Date().toISOString(), model, textInference: true, functionCall: true, toolResultContinuation: true, responseIds: [first.id, second.id, third.id] }, null, 2));
