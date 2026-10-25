import { describe, it, expect } from 'vitest';
import {
  agyAgent,
  agyBackend,
  geminiAgent,
  geminiBackend,
  geminiContentsToCommon,
  geminiContentsFromCommon,
  geminiToolsToCommon,
  geminiToolsFromCommon,
  sanitizeGeminiSchema,
} from './agy.js';
import { recordAgyCallSignature } from '../agy-codeassist.js';
import type { StreamCtx, CommonEvent, CommonMessage } from '../types.js';

const ctx = (model = 'gemini-2.5-pro'): StreamCtx => ({ id: 'req-1', created: 1000, model, first: true });
const stream = (a: any, evs: CommonEvent[]) => {
  const c = ctx();
  return evs.map((e) => a.formatStreamChunk(e, c)).join('');
};

describe('Gemini content converters', () => {
  it('converts Gemini contents with text and functionCall to CommonMessage', () => {
    const geminiContents = [
      {
        role: 'user',
        parts: [{ text: 'Please list files' }],
      },
      {
        role: 'model',
        parts: [
          { text: 'Sure, let me check.' },
          {
            functionCall: {
              name: 'list_dir',
              args: { DirectoryPath: '/Users/test' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'list_dir',
              response: { output: 'file1.txt\nfile2.txt' },
            },
          },
        ],
      },
    ];

    const common = geminiContentsToCommon(geminiContents);
    expect(common).toHaveLength(3);
    expect(common[0]).toEqual({ role: 'user', content: 'Please list files' });
    expect(common[1].role).toBe('assistant');
    expect(common[1].content).toBe('Sure, let me check.');
    expect(common[1].toolCalls).toHaveLength(1);
    expect(common[1].toolCalls![0].name).toBe('list_dir');
    expect(JSON.parse(common[1].toolCalls![0].arguments)).toEqual({ DirectoryPath: '/Users/test' });

    expect(common[2].role).toBe('tool');
    expect(common[2].toolName).toBe('list_dir');
    expect(common[2].content).toBe('file1.txt\nfile2.txt');
  });

  it('converts CommonMessages back to Gemini contents format', () => {
    const messages: CommonMessage[] = [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: 'calling tool',
        toolCalls: [{ id: 'c1', name: 'grep', arguments: '{"Query":"foo"}' }],
      },
      { role: 'tool', toolName: 'grep', content: '{"matches":[]}' },
    ];

    const gemini = geminiContentsFromCommon(messages);
    expect(gemini).toHaveLength(3);
    expect(gemini[0]).toEqual({ role: 'user', parts: [{ text: 'hello' }] });
    expect(gemini[1].role).toBe('model');
    expect(gemini[1].parts).toHaveLength(2);
    expect(gemini[1].parts[0]).toEqual({ text: 'calling tool' });
    expect(gemini[1].parts[1].functionCall.name).toBe('grep');
    expect(gemini[1].parts[1].functionCall.args).toEqual({ Query: 'foo' });

    expect(gemini[2].role).toBe('user');
    expect(gemini[2].parts[0].functionResponse.name).toBe('grep');
    expect(gemini[2].parts[0].functionResponse.response).toEqual({ matches: [] });
  });

  it('wraps non-object tool results — functionResponse.response must be a Struct', () => {
    const scalar = geminiContentsFromCommon([
      { role: 'tool', toolName: 'count', content: '5' },
    ]);
    expect(scalar[0].parts[0].functionResponse.response).toEqual({ output: 5 });

    const arr = geminiContentsFromCommon([
      { role: 'tool', toolName: 'ls', content: '[1,2]' },
    ]);
    expect(arr[0].parts[0].functionResponse.response).toEqual({ output: [1, 2] });

    const nullish = geminiContentsFromCommon([
      { role: 'tool', toolName: 'noop', content: 'null' },
    ]);
    expect(nullish[0].parts[0].functionResponse.response).toEqual({ output: null });

    const nonJson = geminiContentsFromCommon([
      { role: 'tool', toolName: 'sh', content: 'line1\nline2' },
    ]);
    expect(nonJson[0].parts[0].functionResponse.response).toEqual({ output: 'line1\nline2' });
  });

  it('round-trips thoughtSignature on parts and functionCalls when preserving', () => {
    const contents = [
      {
        role: 'model',
        parts: [
          { thought: true, text: 'plan' },
          { thoughtSignature: 'sig-1', text: '' },
          { functionCall: { name: 'ls', args: {} }, thoughtSignature: 'sig-2' },
        ],
      },
    ];
    const common = geminiContentsToCommon(contents);
    expect(common[0].parts).toContainEqual({ type: 'thinking', text: 'plan' });
    expect(common[0].parts).toContainEqual({ type: 'thinking', text: '', signature: 'sig-1' });
    expect(common[0].toolCalls![0].signature).toBe('sig-2');

    // Same-family rebuild keeps signatures; default (cross-wire) drops them.
    const preserved = geminiContentsFromCommon(common, { preserveSignatures: true });
    expect(preserved[0].parts).toContainEqual({ text: '', thought: true, thoughtSignature: 'sig-1' });
    expect(preserved[0].parts.find((p: any) => p.functionCall)?.thoughtSignature).toBe('sig-2');
    // Unsigned thinking text is still forged-CoT — never replayed.
    expect(preserved[0].parts.some((p: any) => p.text === 'plan')).toBe(false);

    const dropped = geminiContentsFromCommon(common);
    // Cross-wire: foreign thinking signatures drop, but replayed functionCall
    // parts always carry a signature — the gateway stash or Google's bypass
    // sentinel — because gemini-3+ hard-400s without one.
    const fnPart = dropped[0].parts.find((p: any) => p.functionCall);
    expect(dropped[0].parts.filter((p: any) => p.thought === true).every((p: any) => !p.thoughtSignature)).toBe(true);
    expect(fnPart.thoughtSignature).toBe('skip_thought_signature_validator');
  });

  it('recovers stashed call signatures and tagged signatures cross-family', () => {
    // Simulate: backend emitted this call with an upstream signature, the
    // foreign-family agent echoed the call back without carrying it.
    recordAgyCallSignature('call_42', 'minted-sig');
    const contents = geminiContentsFromCommon([{
      role: 'assistant',
      toolCalls: [
        { id: 'call_42', name: 'ls', arguments: '{}' }, // stash hit
        { id: 'call_99', name: 'pwd', arguments: '{}' }, // stash miss → bypass
        { id: 'call_7', name: 'cat', arguments: '{}', signature: 'agy1.tagged-sig' },
        { id: 'call_8', name: 'mv', arguments: '{}', signature: 'foreign-sig' },
      ],
      parts: [{ type: 'thinking', text: '', signature: 'agy1.ts' }],
    }]);
    const fns = contents[0].parts.filter((p: any) => p.functionCall);
    expect(fns.map((p: any) => p.thoughtSignature)).toEqual([
      'minted-sig', 'skip_thought_signature_validator', 'tagged-sig', 'skip_thought_signature_validator',
    ]);
    // Tagged thinking signature survives even without preserveSignatures.
    const thinking = contents[0].parts.find((p: any) => p.thought);
    expect(thinking.thoughtSignature).toBe('ts');
  });
});

describe('Gemini tool converters', () => {
  it('converts functionDeclarations to CommonToolDef', () => {
    const rawTools = [
      {
        functionDeclarations: [
          {
            name: 'run_cmd',
            description: 'run a shell command',
            parametersJsonSchema: {
              type: 'object',
              properties: { cmd: { type: 'string' } },
              required: ['cmd'],
            },
          },
        ],
      },
    ];
    const common = geminiToolsToCommon(rawTools);
    expect(common).toHaveLength(1);
    expect(common![0].name).toBe('run_cmd');
    expect(common![0].description).toBe('run a shell command');
    expect(common![0].parameters).toEqual({
      type: 'object',
      properties: { cmd: { type: 'string' } },
      required: ['cmd'],
    });
  });

  it('converts CommonToolDef to Gemini tools format', () => {
    const common = [
      {
        name: 'test_tool',
        description: 'desc',
        parameters: { type: 'object', properties: {} },
      },
    ];
    const gemini = geminiToolsFromCommon(common);
    expect(gemini).toHaveLength(1);
    expect(gemini![0].functionDeclarations).toHaveLength(1);
    expect(gemini![0].functionDeclarations[0].name).toBe('test_tool');
  });

  it('sanitizes JSON-Schema constructs the proto Schema rejects', () => {
    const common = [
      {
        name: 'mcp_tool',
        description: 'MCP-style schema',
        parameters: {
          type: 'object',
          additionalProperties: false,
          $schema: 'http://json-schema.org/draft-07/schema#',
          properties: {
            // type list — "Proto field is not repeating, cannot start list"
            mode: { type: ['string', 'null'], description: 'opt' },
            // bare array union where a Schema was expected
            target: [{ type: 'string' }, { type: 'null' }],
            // pair-list properties form
            nested: {
              type: 'object',
              properties: [{ name: 'inner', value: { type: 'number' } }],
            },
            // anyOf union
            pick: { anyOf: [{ type: 'string' }, { type: 'number' }] },
            // const -> enum
            fixed: { const: 'x', description: 'fixed val' },
            // vendor/custom keys stripped
            msg: { type: 'string', encrypted: true },
          },
          required: ['mode'],
        },
      },
    ];
    const fn = geminiToolsFromCommon(common)![0].functionDeclarations[0];
    const p = fn.parameters;
    expect(p.additionalProperties).toBeUndefined();
    expect(p.$schema).toBeUndefined();
    expect(p.properties.mode).toEqual({ type: 'string', nullable: true, description: 'opt' });
    expect(p.properties.target).toEqual({ type: 'string', nullable: true });
    expect(p.properties.nested).toEqual({ type: 'object', properties: { inner: { type: 'number' } } });
    expect(p.properties.pick.type).toBe('string');
    expect(p.properties.fixed).toEqual({ enum: ['x'], description: 'fixed val' });
    expect(p.properties.msg).toEqual({ type: 'string' });
    expect(p.required).toEqual(['mode']);
  });

  it('falls back to a generic object when a schema node loses all keys', () => {
    const common = [
      {
        name: 'ref_only',
        parameters: {
          type: 'object',
          properties: { ext: { $ref: '#/definitions/x' }, bare: { additionalProperties: true } },
        },
      },
    ];
    const fn = geminiToolsFromCommon(common)![0].functionDeclarations[0];
    expect(fn.parameters.properties.ext).toEqual({ type: 'object' });
    expect(fn.parameters.properties.bare).toEqual({ type: 'object' });
  });

  it('adds items to a bare array type — proto Schema requires it', () => {
    // Tuple arrays that only carried prefixItems (dropped — proto has no
    // equivalent) sanitize to {type:'array'} with no items, which the API
    // rejects with "items.items: missing field".
    const common = [
      {
        name: 'tuple_tool',
        parameters: {
          type: 'object',
          properties: {
            where: {
              type: 'array',
              items: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'string' }], items: false, minItems: 2, maxItems: 2 },
            },
          },
        },
      },
    ];
    const fn = geminiToolsFromCommon(common)![0].functionDeclarations[0];
    const where = fn.parameters.properties.where;
    expect(where.type).toBe('array');
    // items:false becomes the generic-object fallback, but it IS present —
    // the API only requires the field to exist.
    expect(where.items.items).toEqual({ type: 'object' });
    // bare array with no items field at all gets default { type: 'string' }
    const bare = sanitizeGeminiSchema({ type: 'array', prefixItems: [{ type: 'number' }] });
    expect(bare).toEqual({ type: 'array', items: { type: 'string' } });
    // arrays that already declare items are untouched
    const kept = sanitizeGeminiSchema({ type: 'array', items: { type: 'number' } });
    expect(kept).toEqual({ type: 'array', items: { type: 'number' } });
  });
});

describe('geminiAgent (Frontend agy wire -> COMMON)', () => {
  it('parses streamGenerateContent request with systemInstruction and model', () => {
    const body = {
      systemInstruction: { parts: [{ text: 'You are an agent' }] },
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { temperature: 0.7, maxOutputTokens: 2048 },
    };
    const req = geminiAgent.parseRequest('/v1beta/models/gemini-2.5-pro:streamGenerateContent', body);
    expect(req.model).toBe('gemini-2.5-pro');
    expect(req.system).toBe('You are an agent');
    expect(req.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(req.temperature).toBe(0.7);
    expect(req.maxTokens).toBe(2048);
    expect(req.stream).toBe(true);
  });

  it('formats text and tool_call streaming chunks into Gemini SSE', () => {
    const textOut = stream(geminiAgent, [{ type: 'text', text: 'Hello!' }]);
    expect(textOut).toContain('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hello!"}]}}]}');

    const toolOut = stream(geminiAgent, [
      { type: 'tool_call', id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' },
    ]);
    expect(toolOut).toContain('"functionCall":{"name":"read_file","args":{"path":"a.txt"}}');

    const doneOut = stream(geminiAgent, [{ type: 'done' }]);
    expect(doneOut).toContain('"finishReason":"STOP"');
  });

  it('formats GET /v1beta/models response', () => {
    const models = geminiAgent.formatModels([
      { id: 'gemini-2.5-pro', model: 'gemini-2.5-pro' },
      { id: 'gemini-2.5-flash', model: 'gemini-2.5-flash' },
    ]);
    expect(models.models).toHaveLength(2);
    expect(models.models[0].name).toBe('models/gemini-2.5-pro');
  });
});

describe('geminiBackend (COMMON -> Upstream Gemini API)', () => {
  it('builds request with API key in header or query', () => {
    const req = {
      model: 'gemini-2.5-pro',
      system: 'Sys prompt',
      messages: [{ role: 'user' as const, content: 'test' }],
      stream: true,
    };
    const { url, headers, body } = geminiBackend.buildRequest(req as any, 'AIzaSyTestKey');
    expect(url).toContain('/v1beta/models/gemini-2.5-pro:streamGenerateContent');
    expect(headers['x-goog-api-key']).toBe('AIzaSyTestKey');
    const parsed = JSON.parse(body);
    expect(parsed.systemInstruction.parts[0].text).toBe('Sys prompt');
    expect(parsed.contents[0].parts[0].text).toBe('test');
  });

  it('builds request with OAuth token', () => {
    const req = {
      model: 'gemini-2.5-pro',
      messages: [{ role: 'user' as const, content: 'test' }],
      stream: true,
    };
    const cred = JSON.stringify({ access_token: 'ya29.test-token' });
    const { headers } = geminiBackend.buildRequest(req as any, cred);
    expect(headers.Authorization).toBe('Bearer ya29.test-token');
  });

  it('reads Antigravity nested token.access_token instead of sending raw JSON as an API key', () => {
    const cred = JSON.stringify({
      token: { access_token: 'ya29.nested', token_type: 'Bearer', refresh_token: 'rt', expiry: '2099-01-01' },
      auth_method: 'oauth',
    });
    const { headers } = geminiBackend.buildRequest({
      model: 'gemini-2.5-pro',
      messages: [{ role: 'user' as const, content: 'test' }],
      stream: true,
    } as any, cred);
    expect(headers.Authorization).toBe('Bearer ya29.nested');
    expect(headers['x-goog-api-key']).toBeUndefined();
  });

  it('parses SSE chunk with text and functionCall', () => {
    const sseChunk = [
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Thinking..."}]}}]}',
      '',
      'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"cmd","args":{"run":"ls"}}}]},"finishReason":"STOP"}]}',
      '',
    ].join('\n');

    const evs = geminiBackend.parseStreamChunk(sseChunk);
    expect(evs).toHaveLength(3);
    expect(evs[0]).toEqual({ type: 'text', text: 'Thinking...' });
    expect(evs[1]).toEqual({
      type: 'tool_call',
      id: 'cmd',
      name: 'cmd',
      arguments: '{"run":"ls"}',
    });
    expect(evs[2]).toEqual({ type: 'done', finishReason: 'STOP' });
  });

  it('routes OAuth credentials to the Code Assist v1internal envelope', () => {
    const cred = JSON.stringify({
      token: { access_token: 'ya29.oauth', refresh_token: 'rt', expiry: '2099-01-01' },
      auth_method: 'oauth',
    });
    const { url, headers, body } = geminiBackend.buildRequest({
      model: 'gemini-2.5-pro',
      system: 'sys',
      messages: [{ role: 'user' as const, content: 'hi' }],
      stream: true,
    } as any, cred);

    expect(url).toBe('https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse');
    expect(headers.Authorization).toBe('Bearer ya29.oauth');
    expect(headers['User-Agent']).toMatch(/^antigravity\//);
    expect(headers['x-goog-api-key']).toBeUndefined();

    const env = JSON.parse(body);
    expect(env.project).toBe('default-cli-project');
    expect(env.model).toBe('gemini-2.5-pro');
    expect(env.userAgent).toBe('antigravity');
    expect(env.requestId).toMatch(/^agent-/);
    expect(env.request.contents[0].parts[0].text).toBe('hi');
    expect(env.request.systemInstruction.parts[0].text).toBe('sys');
  });

  it('unwraps {"response": ...} Code Assist chunks and emits thoughtSignature', () => {
    const sseChunk = [
      'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"hmm"}]}}],"usageMetadata":{"promptTokenCount":3,"totalTokenCount":3}},"traceId":"t1"}',
      '',
      'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thoughtSignature":"sig-abc","text":""}]},"finishReason":"STOP"}]},"traceId":"t2"}',
      '',
    ].join('\n');

    const evs = geminiBackend.parseStreamChunk(sseChunk);
    expect(evs).toContainEqual({ type: 'usage', usage: { input: 3, output: 0 } });
    expect(evs).toContainEqual({ type: 'thinking_delta', text: 'hmm' });
    // Backend-minted signatures are tagged agy1. so foreign carriers (Responses
    // encrypted_content, Messages thinking signature) can round-trip them.
    expect(evs).toContainEqual({ type: 'thinking_delta', signature: 'agy1.sig-abc' });
    expect(evs).toContainEqual({ type: 'done', finishReason: 'STOP' });
  });

  it('emits thoughtSignature on streamed thinking parts', () => {
    const out = stream(geminiAgent, [{ type: 'thinking_delta', signature: 'sig-x' }]);
    expect(out).toContain('"thoughtSignature":"sig-x"');
    expect(out).toContain('"thought":true');
  });

  it("preserves stable thoughtSignatures across turns using callKey to prevent cache invalidation", () => {
    recordAgyCallSignature(undefined, "sig_t1", "exec:{\"cmd\":\"ls\"}");
    recordAgyCallSignature(undefined, "sig_t2", "exec:{\"cmd\":\"cat\"}");

    const contents = geminiContentsFromCommon([
      { role: "assistant", toolCalls: [{ id: "c1", name: "exec", arguments: JSON.stringify({ cmd: "ls" }) }] },
      { role: "tool", toolName: "exec", toolCallId: "c1", content: "ok" },
      { role: "assistant", toolCalls: [{ id: "c2", name: "exec", arguments: JSON.stringify({ cmd: "cat" }) }] },
      { role: "tool", toolName: "exec", toolCallId: "c2", content: "done" },
    ]);

    const fcParts = contents.flatMap((c) => c.parts).filter((p) => p.functionCall);
    expect(fcParts[0].thoughtSignature).toBe("sig_t1");
    expect(fcParts[1].thoughtSignature).toBe("sig_t2");
  });

  it("merges consecutive tool and user responses into single alternating user turns", () => {
    const contents = geminiContentsFromCommon([
      { role: "assistant", toolCalls: [{ id: "c1", name: "a", arguments: "{}" }] },
      { role: "tool", toolName: "a", toolCallId: "c1", content: "res1" },
      { role: "tool", toolName: "b", toolCallId: "c2", content: "res2" },
      { role: "user", content: "followup" },
    ]);
    expect(contents).toHaveLength(2); // model -> user
    expect(contents[0].role).toBe("model");
    expect(contents[1].role).toBe("user");
    expect(contents[1].parts).toHaveLength(3); // 2 functionResponses + 1 text
    expect(contents[1].parts[0].functionResponse.name).toBe("a");
    expect(contents[1].parts[1].functionResponse.name).toBe("b");
    expect(contents[1].parts[2].text).toBe("followup");
  });
});
