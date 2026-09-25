import { describe, it, expect, afterEach } from 'vitest';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { splitThinkingSuffix, applyThinkingOverride, budgetToLevel } from './model-suffix.js';
import { parseModelRoute } from './models.js';
import { parseGatewayConfig, setGatewayConfigOverride } from './gateway-config.js';
import { applyPayloadRules } from '../proxy/payload-rules.js';
import { createSseToJsonArray } from '../proxy/passthrough.js';
import {
  sealCapsule,
  openCapsule,
  expandCompactionCapsules,
  buildSummaryRequest,
  COMPACTION_SUMMARY_PROMPT,
  compactionStreamFrames,
  CPA_CAPSULE_PREFIX,
} from '../proxy/compaction.js';
import { codexResetMs, geminiResetMs, noteUpstreamResult, accountCooledUntil, clearCooldowns } from './cooldown.js';
import { orderCandidates, resetSelectorState, sessionAffinityKey } from './account-selector.js';
import { checkInboundAuth, presentedKey, isAuthExemptPath, INTERNAL_HEADER, INTERNAL_TOKEN } from './inbound-auth.js';
import { selectModelsFormat, formatModelsList, findModelForLookup } from './models-format.js';
import { normalizeInferencePath, splitRoutePrefix } from './paths.js';
import { normalizeWsRequest } from './responses-ws.js';
import type { VirtualModelInfo } from './types.js';

const vm = (accountName: string, provider: string, realModel: string, id = `${accountName} ${realModel}`): VirtualModelInfo => ({
  id, accountName, provider, realModel, displayName: id,
});

afterEach(() => {
  setGatewayConfigOverride(null);
  clearCooldowns();
  resetSelectorState();
});

describe('thinking suffix', () => {
  it('parses the CLIProxyAPI grammar and leaves other parentheses alone', () => {
    expect(splitThinkingSuffix('gpt-5.5(high)')).toEqual({ model: 'gpt-5.5', thinking: { mode: 'level', level: 'high' } });
    expect(splitThinkingSuffix('claude-sonnet-5(8192)')).toEqual({ model: 'claude-sonnet-5', thinking: { mode: 'budget', budget: 8192 } });
    expect(splitThinkingSuffix('m(0)').thinking).toEqual({ mode: 'none' });
    expect(splitThinkingSuffix('m(-1)').thinking).toEqual({ mode: 'auto' });
    expect(splitThinkingSuffix('m(AUTO)').thinking).toEqual({ mode: 'auto' });
    expect(splitThinkingSuffix('Gemini 3.1 Pro (preview)')).toEqual({ model: 'Gemini 3.1 Pro (preview)' });
    expect(budgetToLevel(30000)).toBe('high');
  });

  it('writes the override into each client wire', () => {
    expect(applyThinkingOverride({ reasoning: { summary: 'auto' } }, 'responses', { mode: 'level', level: 'xhigh' }, 'gpt-5.5').reasoning)
      .toEqual({ summary: 'auto', effort: 'xhigh' });
    expect(applyThinkingOverride({ reasoning_effort: 'low' }, 'chat-completions', { mode: 'budget', budget: 24576 }, 'grok-4').reasoning_effort).toBe('high');
    const adaptive = applyThinkingOverride({}, 'messages', { mode: 'level', level: 'high' }, 'claude-opus-5');
    expect(adaptive.thinking).toEqual({ type: 'adaptive' });
    expect(adaptive.output_config.effort).toBe('high');
    const legacy = applyThinkingOverride({ max_tokens: 1000 }, 'messages', { mode: 'budget', budget: 8192 }, 'claude-sonnet-4-5');
    expect(legacy.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
    expect(legacy.max_tokens).toBeGreaterThan(8192);
    expect(applyThinkingOverride({}, 'messages', { mode: 'none' }, 'claude-opus-5').thinking).toEqual({ type: 'disabled' });
    const g3 = applyThinkingOverride({}, 'generateContent', { mode: 'level', level: 'low' }, 'gemini-3.6-flash');
    expect(g3.generationConfig.thinkingConfig).toMatchObject({ thinkingLevel: 'low', includeThoughts: true });
    const g25 = applyThinkingOverride({}, 'generateContent', { mode: 'budget', budget: 2048 }, 'gemini-2.5-pro');
    expect(g25.generationConfig.thinkingConfig).toMatchObject({ thinkingBudget: 2048 });
  });
});

describe('model routing additions', () => {
  const catalog = [
    vm('ed.codex', 'codex', 'gpt-5.5', 'ed.codex GPT 5.5'),
    vm('ef.codex', 'codex', 'gpt-5.5', 'ef.codex GPT 5.5'),
    vm('ed.claude', 'claude', 'claude-sonnet-5', 'ed.claude Claude Sonnet 5'),
    vm('pae', 'agy', 'gemini-3.6-flash', 'pae Gemini 3.6 Flash (High)'),
  ];
  const cfg = parseGatewayConfig({});

  it('keeps a presented id whose label ends in a level-looking paren', () => {
    const r = parseModelRoute('pae Gemini 3.6 Flash (High)', undefined, catalog, cfg);
    expect(r).toMatchObject({ accountName: 'pae', realModel: 'gemini-3.6-flash', resolved: true });
    expect(r.thinking).toBeUndefined();
  });

  it('strips a suffix from virtual and bare ids', () => {
    expect(parseModelRoute('ed.codex GPT 5.5(xhigh)', undefined, catalog, cfg))
      .toMatchObject({ accountName: 'ed.codex', realModel: 'gpt-5.5', thinking: { mode: 'level', level: 'xhigh' }, pinned: true });
    const bare = parseModelRoute('gpt-5.5(high)', undefined, catalog, cfg);
    expect(bare).toMatchObject({ realModel: 'gpt-5.5', pinned: false, resolved: true });
    expect(bare.candidates?.map((c) => c.accountName)).toEqual(['ed.codex', 'ef.codex']);
  });

  it('accepts account/model only for a known account prefix', () => {
    expect(parseModelRoute('ef.codex/gpt-5.5', undefined, catalog, cfg)).toMatchObject({ accountName: 'ef.codex', realModel: 'gpt-5.5', pinned: true });
    expect(parseModelRoute('models/gemini-9', undefined, catalog, cfg)).toMatchObject({ resolved: false });
  });

  it('flags unknown models and keeps header-pinned pass-through', () => {
    expect(parseModelRoute('no-such-model', undefined, catalog, cfg)).toMatchObject({ resolved: false, pinned: false });
    expect(parseModelRoute('no-such-model', 'ed.codex', catalog, cfg)).toMatchObject({ accountName: 'ed.codex', resolved: false, pinned: true });
    expect(parseModelRoute('', undefined, catalog, cfg)).toMatchObject({ realModel: 'default', resolved: true });
  });

  it('resolves aliases to a pooled candidate list and honours exclusions', () => {
    const acfg = parseGatewayConfig({ aliases: { fast: ['gpt-5.5', 'claude-sonnet-5'] }, excludedModels: { 'ed.codex': ['gpt-*'] } });
    const r = parseModelRoute('fast', undefined, catalog, acfg);
    expect(r.resolved).toBe(true);
    expect(r.candidates?.map((c) => c.accountName)).toEqual(['ef.codex', 'ed.claude']);
    expect(parseModelRoute('ed.codex GPT 5.5', undefined, catalog, acfg).accountName).not.toBe('ed.codex');
  });
});

describe('payload rules', () => {
  const cfg = parseGatewayConfig({
    payload: {
      default: [{ models: [{ name: 'gpt-*', protocol: 'responses' }], params: { 'reasoning.summary': 'auto', store: true } }],
      override: [{ models: [{ name: 'claude-*' }], params: { max_tokens: 32000 } }],
      filter: [{ models: [{ name: '*', protocol: 'chat-completions' }], params: ['stream_options'] }],
    },
  });

  it('defaults, overrides and filters by model glob and wire', () => {
    const d = JSON.parse(applyPayloadRules(JSON.stringify({ model: 'gpt-5.5', store: false }), cfg, { model: 'gpt-5.5', upstreamWire: 'responses' }));
    expect(d.reasoning.summary).toBe('auto');
    expect(d.store).toBe(false);
    const o = JSON.parse(applyPayloadRules(JSON.stringify({ max_tokens: 10 }), cfg, { model: 'claude-opus-5', upstreamWire: 'messages' }));
    expect(o.max_tokens).toBe(32000);
    const f = JSON.parse(applyPayloadRules(JSON.stringify({ stream_options: { include_usage: true }, x: 1 }), cfg, { model: 'glm-5', upstreamWire: 'chat-completions' }));
    expect(f).toEqual({ x: 1 });
    const untouched = JSON.stringify({ a: 1 });
    expect(applyPayloadRules(untouched, cfg, { model: 'gemini-3', upstreamWire: 'generateContent' })).toBe(untouched);
    const wrapped = JSON.parse(applyPayloadRules(JSON.stringify({ model: 'x', project: 'p', request: { max_tokens: 1 } }), cfg, { model: 'claude-x' }));
    expect(wrapped.request.max_tokens).toBe(32000);
  });

  it('never defaults a path the client sent', () => {
    const out = JSON.parse(applyPayloadRules(JSON.stringify({ model: 'gpt-5.5' }), cfg, { model: 'gpt-5.5', upstreamWire: 'responses' }, { store: false }));
    expect(out.store).toBeUndefined();
  });
});

describe('SSE → Gemini JSON array', () => {
  it('re-frames events across chunk splits and handles empty streams', () => {
    const c = createSseToJsonArray();
    const out = c.push('data: {"a":1}\r\n\r\nda') + c.push('ta: {"b":2}\n\n') + c.end();
    expect(JSON.parse(out)).toEqual([{ a: 1 }, { b: 2 }]);
    expect(createSseToJsonArray().end()).toBe('[]');
  });
});

describe('compaction capsules', () => {
  it('round-trips asx capsules and expands them into developer context', () => {
    const cap = sealCapsule({ summary: 'did X', model: 'm', account: 'a' });
    expect(openCapsule(cap)?.summary).toBe('did X');
    const body = expandCompactionCapsules({ input: [{ type: 'compaction', encrypted_content: cap }, { type: 'message', role: 'user', content: 'go' }] });
    expect(body.input[0]).toMatchObject({ role: 'developer' });
    expect(body.input[0].content[0].text).toContain('did X');
  });

  it('reads CLIProxyAPI AES-GCM capsules and leaves codex blobs alone', () => {
    const key = createHash('sha256').update('CLIProxyAPI').digest();
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, nonce);
    const ct = Buffer.concat([c.update(JSON.stringify({ summary: 'from cpa', model: 'g', created_at: 1 })), c.final(), c.getAuthTag()]);
    const cap = CPA_CAPSULE_PREFIX + Buffer.concat([nonce, ct]).toString('base64url');
    expect(openCapsule(cap)?.summary).toBe('from cpa');
    const codex = { input: [{ type: 'compaction', encrypted_content: 'gAAAAopaque' }] };
    expect(expandCompactionCapsules(codex)).toBe(codex);
  });

  it('builds the summary turn and stream frames', () => {
    const req = buildSummaryRequest({ model: 'm', stream: true, tools: [{}], input: [{ type: 'compaction_trigger' }, { type: 'message', role: 'user', content: 'hi' }] });
    expect(req.stream).toBe(false);
    expect(req.tools).toBeUndefined();
    expect(req.input).toHaveLength(2);
    expect(req.input[1].content[0].text).toBe(COMPACTION_SUMMARY_PROMPT);
    const frames = compactionStreamFrames('m', 'cap', { input: 1, output: 2 });
    expect(frames.map((f) => f.split('\n')[0])).toEqual([
      'event: response.created', 'event: response.in_progress', 'event: response.output_item.added',
      'event: response.output_item.done', 'event: response.completed',
    ]);
  });
});

describe('cooldowns and account selection', () => {
  it('parses provider reset hints', () => {
    expect(codexResetMs(JSON.stringify({ error: { type: 'usage_limit_reached', resets_in_seconds: 120 } }), 1000)).toBe(121_000);
    expect(codexResetMs(JSON.stringify({ error: { resets_at: 50 } }))).toBe(50_000);
    const g = JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '30s' }] } });
    expect(geminiResetMs(g, 0)).toBe(30_000);
    expect(geminiResetMs('{"error":{"message":"quota, retry after 7s"}}', 0)).toBe(7000);
  });

  it('cools on 429 and orders routable accounts first', () => {
    const cands = [vm('a', 'codex', 'gpt-5.5'), vm('b', 'codex', 'gpt-5.5'), vm('c', 'claude', 'gpt-5.5')];
    const cfg = parseGatewayConfig({});
    noteUpstreamResult('a', 'codex', 429, undefined, JSON.stringify({ error: { resets_in_seconds: 300 } }));
    expect(accountCooledUntil('a')).toBeGreaterThan(Date.now());
    expect(orderCandidates(cands, { cfg, key: 'gpt-5.5' }).map((c) => c.accountName)).toEqual(['b', 'c', 'a']);
    noteUpstreamResult('a', 'codex', 200);
  });

  it('round-robins within the top provider group and keeps session affinity', () => {
    const cands = [vm('a', 'codex', 'm'), vm('b', 'codex', 'm'), vm('c', 'claude', 'm')];
    const rr = parseGatewayConfig({ routing: { strategy: 'round-robin' } });
    const picks = [0, 1, 2].map(() => orderCandidates(cands, { cfg: rr, key: 'm' })[0].accountName);
    expect(picks).toEqual(['a', 'b', 'a']);
    const aff = parseGatewayConfig({ routing: { strategy: 'round-robin', sessionAffinity: { enabled: true } } });
    const first = orderCandidates(cands, { cfg: aff, key: 'x', affinityKey: 'pck:1' })[0].accountName;
    expect(orderCandidates(cands, { cfg: aff, key: 'x', affinityKey: 'pck:1' })[0].accountName).toBe(first);
    const w = parseGatewayConfig({ routing: { strategy: 'weighted', weights: { a: 3, b: 1 } } });
    const counts: Record<string, number> = {};
    for (let i = 0; i < 8; i++) { const n = orderCandidates(cands, { cfg: w, key: 'w' })[0].accountName; counts[n] = (counts[n] || 0) + 1; }
    expect(counts).toEqual({ a: 6, b: 2 });
  });

  it('extracts affinity keys in CLIProxyAPI order', () => {
    expect(sessionAffinityKey({ 'x-claude-code-session-id': 's1', session_id: 's2' }, {})).toBe('cc:s1');
    expect(sessionAffinityKey({}, { prompt_cache_key: 'k' })).toBe('pck:k');
    expect(sessionAffinityKey({}, {})).toBeUndefined();
  });
});

describe('inbound auth', () => {
  it('accepts every CLIProxyAPI carrier', () => {
    const keys = ['k1'];
    expect(checkInboundAuth({ headers: { authorization: 'Bearer k1' }, url: '/' }, keys).ok).toBe(true);
    expect(checkInboundAuth({ headers: { authorization: 'k1' }, url: '/' }, keys).ok).toBe(true);
    expect(checkInboundAuth({ headers: { 'x-api-key': 'k1' }, url: '/' }, keys).ok).toBe(true);
    expect(checkInboundAuth({ headers: { 'x-goog-api-key': 'k1' }, url: '/' }, keys).ok).toBe(true);
    expect(checkInboundAuth({ headers: {}, url: '/v1beta/models/x:generateContent?key=k1' }, keys).ok).toBe(true);
    expect(checkInboundAuth({ headers: {}, url: '/x?auth_token=k1' }, keys).ok).toBe(true);
    expect(checkInboundAuth({ headers: {}, url: '/' }, keys)).toEqual({ ok: false, message: 'Missing API key' });
    expect(checkInboundAuth({ headers: { 'x-api-key': 'nope' }, url: '/' }, keys)).toEqual({ ok: false, message: 'Invalid API key' });
    expect(checkInboundAuth({ headers: { [INTERNAL_HEADER]: INTERNAL_TOKEN }, url: '/' }, keys).ok).toBe(true);
    expect(checkInboundAuth({ headers: {}, url: '/' }, []).ok).toBe(true);
    expect(presentedKey({ headers: { authorization: 'bearer  zz ' }, url: '/' })).toBe('zz');
    expect(isAuthExemptPath('GET', '/healthz')).toBe(true);
    expect(isAuthExemptPath('GET', '/dashboard/x')).toBe(true);
    expect(isAuthExemptPath('GET', '/api/usage')).toBe(false);
  });
});

describe('models format and paths', () => {
  it('selects the CLIProxyAPI list format', () => {
    expect(selectModelsFormat('/v1beta/models', '/v1beta/models', {})).toBe('gemini');
    expect(selectModelsFormat('/v1/models', '/v1/models', { 'user-agent': 'grok-shell/0.2' })).toBe('grok-shell');
    expect(selectModelsFormat('/v1/models', '/v1/models?client_version=0.155.0', {})).toBe('codex');
    expect(selectModelsFormat('/v1/models', '/v1/models', { 'user-agent': 'claude-cli/2.1 (external, cli)' })).toBe('anthropic');
    expect(selectModelsFormat('/v1/models', '/v1/models', { 'anthropic-version': '2023-06-01' })).toBe('anthropic');
    expect(selectModelsFormat('/v1/models', '/v1/models', {})).toBe('openai');
    const models = [vm('ed.codex', 'codex', 'gpt-5.5', 'ed.codex GPT 5.5')];
    const anth = formatModelsList('anthropic', models);
    expect(anth).toMatchObject({ has_more: false, first_id: expect.any(String), last_id: expect.any(String) });
    expect(formatModelsList('codex', models).models[0].slug).toBe('ed.codex GPT 5.5');
    expect(formatModelsList('openai', models, ['fast']).data.map((d: any) => d.id)).toEqual(['ed.codex GPT 5.5', 'fast']);
    expect(findModelForLookup(models, 'models/gpt-5.5')?.accountName).toBe('ed.codex');
  });

  it('reads model / profile routes baked into the base URL', () => {
    expect(splitRoutePrefix('/asx-model/pae%20Gemini%203.6%20Flash%20(High)/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent'))
      .toEqual({ path: '/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent', model: 'pae Gemini 3.6 Flash (High)' });
    expect(splitRoutePrefix('/asx-profile/ef.codex/backend-api/codex/responses')).toEqual({ path: '/v1/responses', profile: 'ef.codex' });
    expect(splitRoutePrefix('/v1/models')).toEqual({ path: '/v1/models' });
  });

  it('maps codex chatgpt_base_url aliases', () => {
    expect(normalizeInferencePath('/backend-api/codex/responses')).toBe('/v1/responses');
    expect(normalizeInferencePath('/backend-api/codex/responses/compact')).toBe('/v1/responses/compact');
    expect(normalizeInferencePath('/backend-api/codex/alpha/search')).toBe('/v1/alpha/search');
    expect(normalizeInferencePath('/backend-api/codex/other')).toBe('/backend-api/codex/other');
  });
});

describe('responses websocket request normalization', () => {
  it('merges incremental turns onto the previous request and output', () => {
    const state: any = { lastOutput: [] };
    const first = normalizeWsRequest({ type: 'response.create', model: 'm', input: [{ type: 'message', role: 'user', content: 'a' }] }, state);
    expect(first.body).toMatchObject({ model: 'm', stream: true });
    state.lastRequest = first.body;
    state.lastOutput = [{ type: 'message', role: 'assistant', content: 'b' }];
    state.lastResponseId = 'resp_1';
    const next = normalizeWsRequest({ type: 'response.create', previous_response_id: 'resp_1', input: [{ type: 'message', role: 'user', content: 'c' }] }, state);
    expect(next.body.input.map((i: any) => i.content)).toEqual(['a', 'b', 'c']);
    expect(next.body.previous_response_id).toBeUndefined();
    expect(normalizeWsRequest({ type: 'response.create', previous_response_id: 'resp_x', input: [] }, state).error?.code).toBe('previous_response_not_found');
    expect(normalizeWsRequest({ type: 'session.update' }, state).error?.status).toBe(400);
    expect(normalizeWsRequest({ type: 'response.create', model: 'm', input: [], generate: false }, { lastOutput: [] }).prewarm).toBe(true);
  });
});

describe('upstream error responses', () => {
  it('maps upstream failures to retryable wire errors', async () => {
    const { upstreamErrorResponse, upstreamErrorMessage } = await import('./server.js');
    expect(upstreamErrorResponse('messages', 429, 'slow down')).toEqual({ status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } } });
    expect(upstreamErrorResponse('messages', 401, 'x').status).toBe(502);
    expect((upstreamErrorResponse('messages', 401, 'x').body as any).error.type).toBe('api_error');
    expect(upstreamErrorResponse('responses', 503, 'm')).toEqual({ status: 503, body: { error: { message: 'm', type: 'server_error', code: null } } });
    expect(upstreamErrorResponse('generateContent', 429, 'q').body).toEqual({ error: { code: 429, message: 'q', status: 'RESOURCE_EXHAUSTED' } });
    expect(upstreamErrorMessage('{"type":"error","error":{"type":"rate_limit_error","message":"too many"}}')).toBe('too many');
    expect(upstreamErrorMessage('{"detail":"nope"}')).toBe('nope');
  });
});

describe('context overflow re-phrasing', () => {
  it('turns any provider overflow into the harness compaction trigger', async () => {
    const { upstreamErrorResponse } = await import('./server.js');
    const codexMsg = 'Your input exceeds the context window of this model. Please adjust your input and try again.';
    expect(upstreamErrorResponse('messages', 400, codexMsg)).toEqual({ status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: `prompt is too long: ${codexMsg}` } } });
    expect((upstreamErrorResponse('responses', 400, 'prompt is too long: 250000 tokens > 200000 maximum').body as any).error.code).toBe('context_length_exceeded');
    const { claudeAgent } = await import('../proxy/adapters/claude.js');
    const out = claudeAgent.formatStreamChunk({ type: 'error', message: 'maximum context length is 128000 tokens' }, { id: 'm', created: 0, model: 'x', first: false } as any);
    expect(out).toContain('prompt is too long');
    const { codexAgent } = await import('../proxy/adapters/codex.js');
    const c = codexAgent.formatStreamChunk({ type: 'error', message: 'This model\'s maximum context length is 131072 tokens' }, { id: 'r', created: 0, model: 'x', first: false } as any);
    expect(c).toContain('context_length_exceeded');
    expect(c).toContain('response.failed');
  });
});

describe('review fixes', () => {
  it('does not treat quota / rate wording as a context overflow', async () => {
    const { isContextOverflowMessage } = await import('../proxy/types.js');
    const { upstreamErrorResponse } = await import('./server.js');
    expect(isContextOverflowMessage('You exceeded your monthly token limit')).toBe(false);
    expect(isContextOverflowMessage('too many tokens per minute')).toBe(false);
    expect(isContextOverflowMessage('The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).')).toBe(true);
    expect(isContextOverflowMessage("This model's maximum prompt length is 131072 but the request contains 140000 tokens.")).toBe(true);
    expect(upstreamErrorResponse('messages', 429, 'maximum context length reached for quota').status).toBe(429);
  });

  it('ends chat and Gemini streams with an error payload, not a success finish', async () => {
    const { grokAgent } = await import('../proxy/adapters/grok.js');
    const { agyAgent } = await import('../proxy/adapters/agy.js');
    const g = grokAgent.formatStreamChunk({ type: 'error', message: 'upstream 503' }, { id: 'x', created: 0, model: 'm', first: false } as any);
    expect(g).toContain('"error"');
    expect(g).not.toContain('[DONE]');
    expect(g).not.toContain('"finish_reason":"stop"');
    const a = agyAgent.formatStreamChunk({ type: 'error', message: 'upstream 503' }, { id: 'x', created: 0, model: 'm', first: false } as any);
    expect(a).toContain('"UNAVAILABLE"');
    expect(a).not.toContain('SAFETY');
  });

  it('pairs id-less results only with the preceding assistant turn', async () => {
    const { messagesToInput } = await import('../proxy/adapters/codex.js');
    const out = messagesToInput([
      { role: 'assistant', content: '', toolCalls: [{ id: '', name: 'a', arguments: '{}' }] },
      { role: 'assistant', content: 'moved on' },
      { role: 'tool', content: 'late result' },
    ] as any, false);
    expect(out.some((i: any) => i.type === 'function_call_output')).toBe(false);
    expect(JSON.stringify(out)).toContain('Tool result: late result');
  });

  it('writes an error frame when the passthrough upstream goes idle', async () => {
    const { pipeUpstreamResponse } = await import('../proxy/passthrough.js');
    const stalled = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('event: message_start\ndata: {}\n\n')); } });
    const chunks: string[] = [];
    const res: any = { writeHead() {}, write: (c: any) => { chunks.push(String(c)); return true; }, end() {}, once() {} };
    await pipeUpstreamResponse(new Response(stalled, { headers: { 'content-type': 'text/event-stream' } }), res, () => false, { family: 'messages', idleTimeoutMs: 30 });
    expect(chunks.join('')).toContain('event: error');
  });
});
