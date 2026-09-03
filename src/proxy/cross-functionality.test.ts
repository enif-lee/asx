import { describe, it, expect, vi, afterEach } from 'vitest';
import { startProxy } from './server.js';
import { clearRemoteModelCache } from './models.js';

afterEach(() => {
  clearRemoteModelCache();
  vi.restoreAllMocks();
});

describe('Cross Functionality: agy (frontend) <> z.ai (backend)', () => {
  it('serves Z.AI models in Gemini /v1beta/models format for agy', async () => {
    const proxy = await startProxy({
      sourceProvider: 'agy',
      targetProvider: 'zai',
      targetCredential: { raw: 'dummy-zai-key' },
    });

    try {
      const res = await fetch(`${proxy.url}/v1beta/models`);
      expect(res.status).toBe(200);
      const data: any = await res.json();
      expect(data.models).toBeDefined();
      expect(Array.isArray(data.models)).toBe(true);

      const modelNames = data.models.map((m: any) => m.name);
      expect(modelNames).toContain('models/glm-5.2');
    } finally {
      proxy.stop();
    }
  });

  it('translates agy streamGenerateContent to Z.AI chat.completions and streams back Gemini SSE', async () => {
    let capturedUpstreamBody: any = null;
    let capturedUpstreamHeaders: any = null;

    // Mock upstream Z.AI call
    const originalFetch = globalThis.fetch;
    (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url.includes('api.z.ai')) {
        capturedUpstreamHeaders = init?.headers;
        capturedUpstreamBody = JSON.parse(init?.body as string);

        // Return SSE stream from Z.AI
        const sseLines = [
          'data: {"id":"chat-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello "}}]}',
          '',
          'data: {"id":"chat-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"from ZAI!"}}]}',
          '',
          'data: {"id":"chat-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');

        return new Response(sseLines, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return originalFetch(url, init);
    };

    const proxy = await startProxy({
      sourceProvider: 'agy',
      targetProvider: 'zai',
      targetCredential: { raw: 'zai-api-key-123' },
    });

    try {
      const agyReq = {
        systemInstruction: { parts: [{ text: 'You are an agy assistant' }] },
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Say hi' }],
          },
        ],
        generationConfig: { temperature: 0.5 },
      };

      const res = await originalFetch(`${proxy.url}/v1beta/models/glm-5.2:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': 'dummy-key',
        },
        body: JSON.stringify(agyReq),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');

      // Verify upstream request sent to Z.AI
      expect(capturedUpstreamHeaders.Authorization).toBe('Bearer zai-api-key-123');
      expect(capturedUpstreamBody.model).toBe('glm-5.2');
      expect(capturedUpstreamBody.messages[0]).toEqual({ role: 'system', content: 'You are an agy assistant' });
      expect(capturedUpstreamBody.messages[1]).toEqual({ role: 'user', content: 'Say hi' });
      expect(capturedUpstreamBody.temperature).toBe(0.5);

      // Verify streaming response received by agy
      const text = await res.text();
      expect(text).toContain('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hello "}]}}]}');
      expect(text).toContain('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"from ZAI!"}]}}]}');
      expect(text).toContain('"finishReason":"STOP"');
    } finally {
      proxy.stop();
      globalThis.fetch = originalFetch;
    }
  });

  it('handles Tool Calling from agy -> Z.AI -> agy and round-trip tool responses', async () => {
    let capturedToolCalls: any = null;

    const originalFetch = globalThis.fetch;
    (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url.includes('api.z.ai')) {
        capturedToolCalls = JSON.parse(init?.body as string);

        // Z.AI emits a tool call chunk
        const sseLines = [
          'data: {"id":"tc-1","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_99","type":"function","function":{"name":"run_cmd","arguments":"{\\"cmd\\":\\"git status\\"}"}}]}}]}',
          '',
          'data: {"id":"tc-1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');

        return new Response(sseLines, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return originalFetch(url, init);
    };

    const proxy = await startProxy({
      sourceProvider: 'agy',
      targetProvider: 'zai',
      targetCredential: { raw: 'zai-key' },
    });

    try {
      // Step 1: agy invokes prompt with tools defined
      const agyReq = {
        contents: [{ role: 'user', parts: [{ text: 'Check git status' }] }],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'run_cmd',
                description: 'run bash command',
                parametersJsonSchema: {
                  type: 'object',
                  properties: { cmd: { type: 'string' } },
                  required: ['cmd'],
                },
              },
            ],
          },
        ],
      };

      const res = await originalFetch(`${proxy.url}/v1beta/models/glm-5.2:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(agyReq),
      });

      expect(res.status).toBe(200);

      // Verify tools were translated to Chat Completions tools format for Z.AI
      expect(capturedToolCalls.tools).toBeDefined();
      expect(capturedToolCalls.tools[0].function.name).toBe('run_cmd');
      expect(capturedToolCalls.tools[0].function.parameters.properties.cmd).toBeDefined();

      // Verify agy received Gemini functionCall SSE
      const responseText = await res.text();
      expect(responseText).toContain('"functionCall":{"name":"run_cmd","args":{"cmd":"git status"}}');
      expect(responseText).toContain('"finishReason":"STOP"');
    } finally {
      proxy.stop();
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Cross Functionality: codex (frontend) <> agy (backend)', () => {
  it('serves agy models in Codex ModelInfo catalog format', async () => {
    const proxy = await startProxy({
      sourceProvider: 'codex',
      targetProvider: 'agy',
      targetCredential: { raw: 'dummy-gemini-key' },
    });

    try {
      const res = await fetch(`${proxy.url}/v1/models`);
      expect(res.status).toBe(200);
      const data: any = await res.json();
      expect(data.models).toBeDefined();
      const slugs = data.models.map((m: any) => m.slug);
      expect(slugs).toContain('gemini-2.5-pro');
      expect(slugs).toContain('gemini-2.5-flash');
    } finally {
      proxy.stop();
    }
  });

  it('translates Codex /v1/responses request to Gemini streamGenerateContent and returns Codex Responses SSE', async () => {
    let capturedGeminiUrl = '';
    let capturedGeminiHeaders: any = null;
    let capturedGeminiBody: any = null;

    const originalFetch = globalThis.fetch;
    (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url.includes('generativelanguage.googleapis.com')) {
        capturedGeminiUrl = url;
        capturedGeminiHeaders = init?.headers;
        capturedGeminiBody = JSON.parse(init?.body as string);

        // Gemini streaming SSE response
        const geminiSse = [
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hello from Google Gemini!"}]}}]}',
          '',
          'data: {"candidates":[{"finishReason":"STOP","content":{"role":"model","parts":[]}}]}',
          '',
        ].join('\n');

        return new Response(geminiSse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return originalFetch(url, init);
    };

    const proxy = await startProxy({
      sourceProvider: 'codex',
      targetProvider: 'agy',
      targetCredential: { raw: 'AIzaSyMyGeminiKey' },
    });

    try {
      const codexReq = {
        model: 'gemini-2.5-pro',
        instructions: 'You are Codex running on Gemini',
        input: [
          { role: 'user', content: 'Say hello' },
        ],
        stream: true,
      };

      const res = await originalFetch(`${proxy.url}/v1/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(codexReq),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');

      // Verify Gemini upstream request
      expect(capturedGeminiUrl).toContain('/v1beta/models/gemini-2.5-pro:streamGenerateContent');
      expect(capturedGeminiHeaders['x-goog-api-key']).toBe('AIzaSyMyGeminiKey');
      expect(capturedGeminiBody.systemInstruction.parts[0].text).toBe('You are Codex running on Gemini');
      expect(capturedGeminiBody.contents[0].parts[0].text).toBe('Say hello');

      // Verify Codex responses SSE format returned to Codex CLI
      const sseText = await res.text();
      expect(sseText).toContain('response.output_text.delta');
      expect(sseText).toContain('Hello from Google Gemini!');
      expect(sseText).toContain('response.output_text.done');
      expect(sseText).toContain('response.completed');
    } finally {
      proxy.stop();
      globalThis.fetch = originalFetch;
    }
  });

  it('translates tool calls from Gemini backend to Codex Responses tool call wire', async () => {
    const originalFetch = globalThis.fetch;
    (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url.includes('generativelanguage.googleapis.com')) {
        // Gemini emits a function call
        const geminiSse = [
          'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"list_dir","args":{"path":"/workspace"}}}]},"finishReason":"STOP"}]}',
          '',
        ].join('\n');

        return new Response(geminiSse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return originalFetch(url, init);
    };

    const proxy = await startProxy({
      sourceProvider: 'codex',
      targetProvider: 'agy',
      targetCredential: { raw: 'test-key' },
    });

    try {
      const codexReq = {
        model: 'gemini-2.5-pro',
        tools: [
          {
            name: 'list_dir',
            type: 'function',
            description: 'list directory contents',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
        input: [{ role: 'user', content: 'list dir' }],
        stream: true,
      };

      const res = await originalFetch(`${proxy.url}/v1/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(codexReq),
      });

      expect(res.status).toBe(200);
      const sseText = await res.text();
      // Codex Responses wire emits function_call item
      expect(sseText).toContain('"type":"function_call"');
      expect(sseText).toContain('"name":"list_dir"');
      expect(sseText).toContain('/workspace');
    } finally {
      proxy.stop();
      globalThis.fetch = originalFetch;
    }
  });
});
