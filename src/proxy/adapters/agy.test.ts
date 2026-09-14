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
} from './agy.js';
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
});
