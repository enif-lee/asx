// Same-schema passthrough (PROXY_PROTOCOL Phase 1) + COMMON parts coverage.
//
// Same wire family on both ends: the proxy must rewrite only auth/model and pipe the
// upstream body bytes back — no COMMON transcode, no loss of thinking blocks, images,
// native tools, or provider-specific fields.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { startProxy } from './server.js';
import { clearRemoteModelCache } from './models.js';
import { wireFamilyForPath, wireFamilyForProvider, sameWireFamily } from './wire-family.js';
import { rewritePassthrough, pipeUpstreamResponse } from './passthrough.js';

const nativeFetch = globalThis.fetch.bind(globalThis);

function mockUpstream(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const original = globalThis.fetch;
  (globalThis as any).fetch = async (url: any, init?: RequestInit) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1')) return original(url, init);
    return handler(u, init);
  };
  return () => { globalThis.fetch = original; };
}

afterEach(() => {
  clearRemoteModelCache();
  vi.restoreAllMocks();
});

describe('wire-family detection', () => {
  it('maps paths to wire families', () => {
    expect(wireFamilyForPath('/v1/messages')).toBe('messages');
    expect(wireFamilyForPath('/v1/messages/count_tokens')).toBe('messages');
    expect(wireFamilyForPath('/v1/responses')).toBe('responses');
    expect(wireFamilyForPath('/v1/chat/completions')).toBe('chat-completions');
    expect(wireFamilyForPath('/v1beta/models/gemini-2.5-pro:streamGenerateContent')).toBe('generateContent');
    expect(wireFamilyForPath('/v1/models')).toBeUndefined();
  });

  it('maps providers to wire families', () => {
    expect(wireFamilyForProvider('claude')).toBe('messages');
    expect(wireFamilyForProvider('codex')).toBe('responses');
    expect(wireFamilyForProvider('agy')).toBe('generateContent');
    expect(wireFamilyForProvider('gemini')).toBe('generateContent');
    expect(wireFamilyForProvider('grok')).toBe('chat-completions');
    expect(wireFamilyForProvider('zai')).toBe('chat-completions');
    expect(wireFamilyForProvider('cursor')).toBe('binary');
    expect(wireFamilyForProvider('devin')).toBe('binary');
  });

  it('sameWireFamily is true only for equal non-binary families', () => {
    expect(sameWireFamily('messages', 'messages')).toBe(true);
    expect(sameWireFamily('chat-completions', 'chat-completions')).toBe(true);
    expect(sameWireFamily('messages', 'responses')).toBe(false);
    expect(sameWireFamily('binary', 'binary')).toBe(false);
    expect(sameWireFamily(undefined, 'messages')).toBe(false);
  });
});

describe('same-schema passthrough (Phase 1)', () => {
  it('claude -> claude preserves thinking/signature/image blocks verbatim and pipes SSE bytes', async () => {
    let captured: { url: string; headers: any; body: any } | null = null;
    const thinkingSse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[]}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"SIG_ABC"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const restore = mockUpstream((url, init) => {
      captured = { url, headers: init?.headers, body: JSON.parse(init?.body as string) };
      return new Response(thinkingSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });

    const proxy = await startProxy({
      sourceProvider: 'claude', targetProvider: 'claude',
      targetCredential: { raw: JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat-XYZ' } }) },
      refreshModels: false,
    });
    try {
      const reqBody = {
        model: 'claude-opus-4-8',
        max_tokens: 4096,
        thinking: { type: 'enabled', budget_tokens: 2000 },
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }] },
          { role: 'assistant', content: [{ type: 'thinking', thinking: 'prior', signature: 'SIG_OLD' }, { type: 'text', text: 'ok' }] },
          { role: 'user', content: 'go' },
        ],
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        custom_provider_field: { keep: 'me' },
        stream: true,
      };
      const res = await nativeFetch(`${proxy.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'interleaved-thinking-2025-05-14' },
        body: JSON.stringify(reqBody),
      });
      expect(res.status).toBe(200);
      const text = await res.text();

      // Upstream body is the agent's body verbatim except the resolved model.
      expect(captured!.url).toBe('https://api.anthropic.com/v1/messages?beta=true');
      expect(captured!.body.model).toBe('claude-opus-4-8');
      expect(captured!.body.system[0]).toEqual({
        type: 'text',
        text: "You are Claude Code, Anthropic's official CLI for Claude.",
      });
      expect(captured!.body.thinking).toEqual({ type: 'enabled', budget_tokens: 2000 });
      expect(captured!.body.messages[0].content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
      expect(captured!.body.messages[1].content[0]).toEqual({ type: 'thinking', thinking: 'prior', signature: 'SIG_OLD' });
      expect(captured!.body.tools).toEqual([{ type: 'web_search_20250305', name: 'web_search' }]);
      expect(captured!.body.custom_provider_field).toEqual({ keep: 'me' });

      // Auth rewritten to the backend credential; agent beta features merged in.
      expect(captured!.headers.authorization ?? captured!.headers.Authorization).toBe('Bearer sk-ant-oat-XYZ');
      expect(String(captured!.headers['anthropic-beta'])).toContain('oauth-2025-04-20');
      expect(String(captured!.headers['anthropic-beta'])).toContain('interleaved-thinking-2025-05-14');

      // Response bytes are the upstream bytes verbatim — signature_delta survives.
      expect(text).toBe(thinkingSse);
    } finally {
      proxy.stop();
      restore();
    }
  });

  it('claude -> zai stays on COMMON (cross-family never passes through)', async () => {
    let captured: any = null;
    const restore = mockUpstream((url, init) => {
      captured = { url, body: JSON.parse(init?.body as string) };
      return new Response('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    });
    const proxy = await startProxy({
      sourceProvider: 'claude', targetProvider: 'zai',
      targetCredential: { raw: 'zai-key' }, refreshModels: false,
    });
    try {
      const res = await nativeFetch(`${proxy.url}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-asx-glm-5.2',
          stream: true,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'thinking', thinking: 'x', signature: 'S' }] }],
        }),
      });
      const text = await res.text();
      // COMMON path: chat-completions body, thinking part dropped, no signature leaks.
      expect(captured!.url).toContain('api.z.ai');
      expect(JSON.stringify(captured!.body)).not.toContain('signature');
      expect(captured!.body.messages[0].role).toBe('user');
      expect(text).toContain('content_block_delta');
    } finally {
      proxy.stop();
      restore();
    }
  });

  it('codex -> codex preserves the Responses body and forces store:false + subscription auth', async () => {
    let captured: { url: string; headers: any; body: any } | null = null;
    const restore = mockUpstream((url, init) => {
      captured = { url, headers: init?.headers, body: JSON.parse(init?.body as string) };
      return new Response('data: {"type":"response.output_text.delta","delta":"yo"}\n\ndata: {"type":"response.completed"}\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    });
    const proxy = await startProxy({
      sourceProvider: 'codex', targetProvider: 'codex',
      targetCredential: { raw: JSON.stringify({ tokens: { access_token: 'at-1', account_id: 'acct-9' } }) },
      refreshModels: false,
    });
    try {
      const res = await nativeFetch(`${proxy.url}/v1/responses`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-5.5',
          instructions: 'be terse',
          input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }, { type: 'input_image', image_url: 'data:image/png;base64,QUJD' }] },
            { type: 'function_call', call_id: 'c1', name: 'spawn_agent', namespace: 'multi_agent_v1', arguments: '{}' },
          ],
          tools: [{ type: 'namespace', name: 'multi_agent_v1', tools: [{ type: 'function', name: 'spawn_agent' }] }],
          reasoning: { effort: 'high' },
          include: ['reasoning.encrypted_content'],
          store: true, // agent asked for store; subscription endpoint forces false
          stream: true,
        }),
      });
      await res.text();
      expect(captured!.url).toBe('https://chatgpt.com/backend-api/codex/responses');
      expect(captured!.body.store).toBe(false);
      expect(captured!.body.reasoning).toEqual({ effort: 'high' });
      expect(captured!.body.include).toEqual(['reasoning.encrypted_content']);
      // Namespace tool group survives — no flattening on the same-wire path.
      expect(captured!.body.tools[0].type).toBe('namespace');
      expect(captured!.body.input[1].namespace).toBe('multi_agent_v1');
      expect(captured!.body.input[0].content[1].type).toBe('input_image');
      expect(captured!.headers.Authorization).toBe('Bearer at-1');
      expect(captured!.headers['chatgpt-account-id']).toBe('acct-9');
      expect(captured!.body.stream).toBe(true);
    } finally {
      proxy.stop();
      restore();
    }
  });

  it('grok -> zai disables GLM thinking unless the agent already set it', () => {
    const rewritten = rewritePassthrough('zai', {
      path: '/v1/chat/completions',
      body: { model: 'glm-5.3-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      cred: 'zai-key',
      model: 'glm-5.3-flash',
    });
    expect(rewritten).toBeDefined();
    expect(JSON.parse(rewritten!.body).thinking).toEqual({ type: 'disabled' });
    const kept = rewritePassthrough('zai', {
      path: '/v1/chat/completions',
      body: { model: 'glm-5.3-flash', thinking: { type: 'enabled' }, messages: [{ role: 'user', content: 'hi' }] },
      cred: 'zai-key',
      model: 'glm-5.3-flash',
    });
    expect(JSON.parse(kept!.body).thinking).toEqual({ type: 'enabled' });
  });

  it('drops Codex passthrough when the agent asked for a non-stream response', () => {
    expect(rewritePassthrough('codex', {
      path: '/v1/responses',
      body: { model: 'gpt-5.6-luna', input: 'hi', stream: false },
      cred: JSON.stringify({ tokens: { access_token: 'at', account_id: 'acct' } }),
      model: 'gpt-5.6-luna',
    })).toBeUndefined();
  });

  it('agy -> agy rewrites the model in the URL path and preserves inlineData', async () => {
    let captured: { url: string; headers: any; body: any } | null = null;
    const restore = mockUpstream((url, init) => {
      captured = { url, headers: init?.headers, body: JSON.parse(init?.body as string) };
      return new Response('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    });
    const proxy = await startProxy({
      sourceProvider: 'agy', targetProvider: 'agy',
      targetCredential: { raw: 'AIzaKEY' }, refreshModels: false,
    });
    try {
      const res = await nativeFetch(`${proxy.url}/v1beta/models/gemini-2.5-pro:streamGenerateContent`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'see' }, { inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } }] }],
          generationConfig: { temperature: 0.2 },
        }),
      });
      const text = await res.text();
      expect(captured!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
      expect(captured!.headers['x-goog-api-key']).toBe('AIzaKEY');
      expect(captured!.body.contents[0].parts[1]).toEqual({ inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } });
      expect(captured!.body.generationConfig.temperature).toBe(0.2);
      expect(text).toContain('data: {"candidates"');
    } finally {
      proxy.stop();
      restore();
    }
  });

  it('grok -> grok rewrites bearer + model and preserves the chat-completions body', async () => {
    let captured: { url: string; headers: any; body: any } | null = null;
    const restore = mockUpstream((url, init) => {
      captured = { url, headers: init?.headers, body: JSON.parse(init?.body as string) };
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    });
    const proxy = await startProxy({
      sourceProvider: 'grok', targetProvider: 'grok',
      targetCredential: { raw: 'xai-api-key' }, refreshModels: false,
    });
    try {
      const res = await nativeFetch(`${proxy.url}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'grok-build',
          stream: true,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] }],
          reasoning_effort: 'high',
        }),
      });
      await res.text();
      expect(captured!.url).toBe('https://api.x.ai/v1/chat/completions');
      expect(captured!.headers.Authorization).toBe('Bearer xai-api-key');
      expect(captured!.body.model).toBe('grok-build');
      expect(captured!.body.reasoning_effort).toBe('high');
      expect(captured!.body.messages[0].content[1].type).toBe('image_url');
    } finally {
      proxy.stop();
      restore();
    }
  });

  it('count_tokens forwards to the Claude upstream when the backend is claude', async () => {
    let captured: { url: string; body: any } | null = null;
    const restore = mockUpstream((url, init) => {
      captured = { url, body: JSON.parse(init?.body as string) };
      return new Response(JSON.stringify({ input_tokens: 42 }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const proxy = await startProxy({
      sourceProvider: 'claude', targetProvider: 'claude',
      targetCredential: { raw: 'tok' }, refreshModels: false,
    });
    try {
      const res = await nativeFetch(`${proxy.url}/v1/messages/count_tokens`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-opus-4-8', messages: [{ role: 'user', content: 'hello' }] }),
      });
      expect(await res.json()).toEqual({ input_tokens: 42 }); // real upstream answer, not an estimate
      expect(captured!.url).toBe('https://api.anthropic.com/v1/messages/count_tokens?beta=true');
      expect(captured!.body.model).toBe('claude-opus-4-8');
    } finally {
      proxy.stop();
      restore();
    }
  });
});

describe('pipeUpstreamResponse', () => {
  // Minimal ServerResponse stub — records head + body, simulates a live socket.
  function stubRes() {
    const chunks: Buffer[] = [];
    let status = 0;
    let headers: any = null;
    let ended = false;
    const res: any = {
      writeHead(s: number, h: any) { status = s; headers = h; },
      write(b: Buffer) { chunks.push(b); return true; },
      end() { ended = true; },
      once() { /* never blocks on drain in the stub */ },
    };
    return { res, chunks, get status() { return status; }, get headers() { return headers; }, get ended() { return ended; } };
  }

  it('pipes status + bytes verbatim and ends the response', async () => {
    const s = stubRes();
    const upstream = new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('data: a\n\n')); c.enqueue(new TextEncoder().encode('data: b\n\n')); c.close(); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    await pipeUpstreamResponse(upstream, s.res, () => false);
    expect(s.status).toBe(200);
    expect(s.headers['content-type']).toBe('text/event-stream');
    expect(Buffer.concat(s.chunks).toString()).toBe('data: a\n\ndata: b\n\n');
    expect(s.ended).toBe(true);
  });

  it('stops reading upstream when the client disconnects mid-stream', async () => {
    const { res } = stubRes();
    let cancelled = false;
    let pulls = 0;
    const upstream = new Response(new ReadableStream({
      pull(c) { pulls++; c.enqueue(new TextEncoder().encode(`data: m${pulls}\n\n`)); },
      cancel() { cancelled = true; },
    }), { status: 200 });
    let closed = false;
    await pipeUpstreamResponse(upstream, res, () => {
      if (pulls >= 2) closed = true;
      return closed;
    });
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(10);
  });

  it('forwards upstream error status instead of synthesizing a 200', async () => {
    const s = stubRes();
    const upstream = new Response('{"error":"bad request"}', { status: 400, headers: { 'content-type': 'application/json' } });
    await pipeUpstreamResponse(upstream, s.res, () => false);
    expect(s.status).toBe(400);
    expect(s.ended).toBe(true);
  });
});

describe('rewritePassthrough unit checks', () => {
  it('peels effort decorations off grok/zai model ids', () => {
    const grokSuffix = rewritePassthrough('grok', {
      path: '/v1/chat/completions',
      body: { model: 'p.grok Grok 4.5', stream: true, messages: [] },
      cred: 'xai-key',
      model: 'grok-4.5-low',
    });
    expect(JSON.parse(grokSuffix!.body)).toMatchObject({
      model: 'grok-4.5', reasoning_effort: 'low',
    });
    const grokBracket = rewritePassthrough('grok', {
      path: '/v1/chat/completions',
      body: { model: 'p.grok Grok 4.5', stream: true, messages: [], reasoning_effort: 'high' },
      cred: 'xai-key',
      model: 'grok-4.5[effort=low]',
    });
    expect(JSON.parse(grokBracket!.body)).toMatchObject({
      model: 'grok-4.5', reasoning_effort: 'high',
    });
    const zai = rewritePassthrough('zai', {
      path: '/v1/chat/completions',
      body: { model: 'p.zai GLM5.3', stream: true, messages: [] },
      cred: 'zai-key',
      model: 'glm-5.3-high',
    });
    expect(JSON.parse(zai!.body)).toMatchObject({
      model: 'glm-5.3', reasoning_effort: 'high', thinking: { type: 'disabled' },
    });
  });

  it('returns undefined for binary backends and never throws', () => {
    expect(rewritePassthrough('cursor', { path: '/v1/messages', body: {}, cred: 'x', model: 'm' })).toBeUndefined();
    expect(rewritePassthrough('devin', { path: '/v1/messages', body: {}, cred: 'x', model: 'm' })).toBeUndefined();
  });

  it('agy rewrite requires the :action suffix', () => {
    expect(rewritePassthrough('agy', { path: '/v1beta/models/foo', body: {}, cred: 'k', model: 'm' })).toBeUndefined();
  });
});

describe('UsageSniffer (passthrough stats observation)', () => {
  it('scans SSE lines per wire family without touching bytes', async () => {
    const { UsageSniffer } = await import('./passthrough.js');
    const seen: any[] = [];
    const sniffer = new UsageSniffer('chat-completions', (u) => seen.push(u));
    const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\n';
    // Split mid-line to prove incremental framing.
    sniffer.push(new TextEncoder().encode(sse.slice(0, 40)));
    sniffer.push(new TextEncoder().encode(sse.slice(40)));
    sniffer.end();
    expect(seen).toEqual([{ input: 10, output: 3 }]);
  });

  it('parses small non-stream JSON bodies', async () => {
    const { UsageSniffer } = await import('./passthrough.js');
    const seen: any[] = [];
    const sniffer = new UsageSniffer('messages', (u) => seen.push(u));
    sniffer.push(new TextEncoder().encode('{"id":"m","type":"message","usage":{"input_tokens":5,"output_tokens":7}}'));
    sniffer.end();
    expect(seen).toEqual([{ input: 5, output: 7 }]);
  });

  it('pipeUpstreamResponse forwards usage to onUsage', async () => {
    const { pipeUpstreamResponse } = await import('./passthrough.js');
    const chunks: Buffer[] = [];
    const res: any = {
      writeHead() {},
      write: (c: Buffer) => { chunks.push(c); return true; },
      end: () => {},
      once: () => {},
    };
    const upstream = new Response(
      'data: {"type":"message_start","message":{"usage":{"input_tokens":8,"output_tokens":1}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":9}}\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
    const seen: any[] = [];
    await pipeUpstreamResponse(upstream, res as any, () => false, {
      family: 'messages',
      onUsage: (u) => seen.push(u),
    });
    expect(Buffer.concat(chunks).toString()).toContain('message_delta');
    expect(seen).toEqual([{ input: 8, output: 1 }, { input: 0, output: 9 }]);
  });
});
