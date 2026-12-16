// LLM providers behind one interface. Three model families on Bedrock act as separate providers
// (own quotas, own failure modes). Prices in INR per 1M tokens (input, output).
const { BedrockRuntimeClient, ConverseCommand, ConverseStreamCommand, InvokeModelCommand } = require('@aws-sdk/client-bedrock-runtime');
const client = new BedrockRuntimeClient({ region: process.env.AWS_REGION || 'ap-south-1' });
const PROVIDERS = {
  nova: { model: 'apac.amazon.nova-lite-v1:0', inr: [5, 20], quality: 2, speed: 3 },
  qwen: { model: 'qwen.qwen3-32b-v1:0', inr: [13, 50], quality: 3, speed: 2 },
  gptoss: { model: 'openai.gpt-oss-120b-1:0', inr: [13, 50], quality: 4, speed: 1 },
};
// Benchmark only (MOCK_PROVIDER=true): a provider with a fixed 400 ms latency, so a load test measures
// the gateway itself without provider quotas. Never enabled on the live deployment.
const MOCK = process.env.MOCK_PROVIDER === 'true';
if (MOCK) PROVIDERS.mock = { model: 'mock-400ms', inr: [0, 0], quality: 0, speed: 0 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cost = (p, u) => ((u.inputTokens || 0) * PROVIDERS[p].inr[0] + (u.outputTokens || 0) * PROVIDERS[p].inr[1]) / 1e6;

// OpenAI messages/tools -> Bedrock Converse.
const toConverse = (req) => {
  const system = req.messages.filter((m) => m.role === 'system').map((m) => ({ text: String(m.content) }));
  const messages = [];
  for (const m of req.messages.filter((x) => x.role !== 'system')) {
    if (m.role === 'tool') {
      const block = { toolResult: { toolUseId: m.tool_call_id, content: [{ text: String(m.content) }] } };
      const last = messages[messages.length - 1];
      if (last?.role === 'user' && last.content.every((c) => c.toolResult)) last.content.push(block); else messages.push({ role: 'user', content: [block] });
    } else if (m.role === 'assistant' && m.tool_calls?.length) {
      messages.push({ role: 'assistant', content: [...(m.content ? [{ text: String(m.content) }] : []), ...m.tool_calls.map((t) => ({ toolUse: { toolUseId: t.id, name: t.function.name, input: JSON.parse(t.function.arguments || '{}') } }))] });
    } else {
      messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: [{ text: String(m.content ?? '') }] });
    }
  }
  const out = { messages, system: system.length ? system : undefined, inferenceConfig: { maxTokens: Math.min(req.max_tokens || 800, 4000), temperature: req.temperature ?? 0.3 } };
  if (req.tools?.length) out.toolConfig = { tools: req.tools.map((t) => ({ toolSpec: { name: t.function.name, description: t.function.description || t.function.name, inputSchema: { json: t.function.parameters || { type: 'object', properties: {} } } } })) };
  return out;
};
const clean = (t) => String(t || '').replace(/<reasoning>[\s\S]*?<\/reasoning>/g, '').replace(/<thinking>[\s\S]*?<\/thinking>/g, '');

const complete = async (provider, req, signal) => {
  if (provider === 'mock') { await sleep(400); return { text: 'ok from the mock provider', toolCalls: [], usage: { inputTokens: 20, outputTokens: 6 }, finish: 'stop' }; }
  const r = await client.send(new ConverseCommand({ modelId: PROVIDERS[provider].model, ...toConverse(req) }), { abortSignal: signal });
  const content = r.output.message.content;
  const toolCalls = content.filter((c) => c.toolUse).map((c) => ({ id: c.toolUse.toolUseId, type: 'function', function: { name: c.toolUse.name, arguments: JSON.stringify(c.toolUse.input || {}) } }));
  return { text: clean(content.map((c) => c.text || '').join('')).trim(), toolCalls, usage: r.usage, finish: toolCalls.length ? 'tool_calls' : r.stopReason === 'max_tokens' ? 'length' : 'stop' };
};
// Yields {text} deltas, {toolCall} and finally {usage, finish}.
async function* stream(provider, req, signal) {
  if (provider === 'mock') { for (let i = 0; i < 10; i++) { await sleep(40); yield { text: `chunk ${i} ` }; } yield { usage: { inputTokens: 20, outputTokens: 20, totalTokens: 40 }, finish: 'stop' }; return; }
  const r = await client.send(new ConverseStreamCommand({ modelId: PROVIDERS[provider].model, ...toConverse(req) }), { abortSignal: signal });
  const tools = {}; let usage = {}; let stop = 'stop';
  for await (const ev of r.stream) {
    if (ev.contentBlockStart?.start?.toolUse) tools[ev.contentBlockStart.contentBlockIndex] = { id: ev.contentBlockStart.start.toolUse.toolUseId, name: ev.contentBlockStart.start.toolUse.name, args: '' };
    if (ev.contentBlockDelta?.delta?.text) yield { text: ev.contentBlockDelta.delta.text };
    if (ev.contentBlockDelta?.delta?.toolUse) tools[ev.contentBlockDelta.contentBlockIndex].args += ev.contentBlockDelta.delta.toolUse.input || '';
    if (ev.messageStop) stop = ev.messageStop.stopReason;
    if (ev.metadata?.usage) usage = ev.metadata.usage;
  }
  for (const t of Object.values(tools)) yield { toolCall: { id: t.id, type: 'function', function: { name: t.name, arguments: t.args || '{}' } } };
  yield { usage, finish: Object.keys(tools).length ? 'tool_calls' : stop === 'max_tokens' ? 'length' : 'stop' };
}
const embed = async (text) => {
  const r = await client.send(new InvokeModelCommand({ modelId: 'amazon.titan-embed-text-v2:0', body: JSON.stringify({ inputText: text.slice(0, 8000), dimensions: 256 }) }));
  return JSON.parse(Buffer.from(r.body).toString()).embedding;
};
module.exports = { PROVIDERS, cost, complete, stream, embed };
