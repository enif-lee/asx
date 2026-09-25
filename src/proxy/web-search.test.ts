import { describe, it, expect } from 'vitest';
import { codexBackend } from './adapters/codex.js';
import { grokBackend } from './adapters/grok.js';
import { claudeAgent } from './adapters/claude.js';

const GROK_KEY = 'xai-key';

describe('cross-wire web search', () => {
  it('parses Responses web_search_call items and url citations', () => {
    const evs = codexBackend.parseStreamChunk([
      `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: 'ws_1', type: 'web_search_call', action: { type: 'search', query: 'node lts', sources: [{ url: 'https://nodejs.org', title: 'Node' }] } } })}`,
      `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 1, item: { id: 'msg_1', type: 'message', content: [{ type: 'output_text', text: 'x', annotations: [{ type: 'url_citation', url: 'https://nodejs.org/en', title: 'Releases' }] }] } })}`,
    ].join('\n'));
    expect(evs).toContainEqual({ type: 'web_search', id: 'ws_1', query: 'node lts', results: [{ url: 'https://nodejs.org', title: 'Node' }] });
    expect(evs).toContainEqual({ type: 'web_search', id: 'cite_msg_1', query: '', results: [{ url: 'https://nodejs.org/en', title: 'Releases' }] });
  });

  it('sends a web_search request to xAI Responses instead of chat completions', () => {
    const common = claudeAgent.parseRequest('/v1/messages', {
      model: 'grok-4.7', stream: true, max_tokens: 100,
      messages: [{ role: 'user', content: 'search node lts' }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }, { name: 'Read', input_schema: { type: 'object', properties: {} } }],
    });
    const up = grokBackend.buildRequest(common, GROK_KEY);
    expect(up.url).toBe('https://api.x.ai/v1/responses');
    const body = JSON.parse(String(up.body));
    expect(body.tools).toContainEqual({ type: 'web_search' });
    expect(body.tools.find((t: any) => t.name === 'Read')?.type).toBe('function');
    expect(body.input[0]).toMatchObject({ type: 'message', role: 'user' });
    // Responses events come back through the grok parser.
    const evs = grokBackend.parseStreamChunk(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hi' })}`);
    expect(evs).toEqual([{ type: 'text', text: 'hi' }]);
  });

  it('renders searches as Anthropic server_tool_use + web_search_tool_result', () => {
    const ctx: any = { id: 'm', created: 0, model: 'x', first: true };
    const out = claudeAgent.formatStreamChunk({ type: 'web_search', id: 'ws_1', query: 'node lts', results: [{ url: 'https://nodejs.org', title: 'Node' }] }, ctx)
      + claudeAgent.formatStreamChunk({ type: 'web_search', id: 'cite_x', query: '', results: [{ url: 'https://a' }] }, ctx)
      + claudeAgent.formatStreamChunk({ type: 'text', text: 'answer' }, ctx)
      + claudeAgent.formatStreamChunk({ type: 'done' }, ctx);
    expect(out).toContain('"type":"server_tool_use"');
    expect(out).toContain('"partial_json":"{\\"query\\":\\"node lts\\"}"');
    expect(out).toContain('"type":"web_search_tool_result"');
    expect(out).toContain('"url":"https://nodejs.org"');
    expect(out.match(/web_search_tool_result/g)?.length).toBe(1); // citation-only event after a search is folded
    expect(out).toContain('"stop_reason":"end_turn"');
    const nonStream = claudeAgent.formatResponse({ text: 'a', parts: [{ type: 'web_search', id: 'ws_2', query: 'q', results: [{ url: 'https://b' }] }, { type: 'text', text: 'a' }] }, {} as any);
    expect(nonStream.content.map((c: any) => c.type)).toEqual(['server_tool_use', 'web_search_tool_result', 'text']);
  });
});

describe('Anthropic server-side web search through the Claude backend', () => {
  it('keeps server_tool_use input out of client tool calls and pairs query with results', async () => {
    const { claudeBackend } = await import('./adapters/claude.js');
    const { toolAccumulator } = await import('./server.js');
    const parse = claudeBackend.createEventParser!();
    const ev = (o: any) => `event: x\ndata: ${JSON.stringify(o)}`;
    const events = [
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } }),
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"node lts"}' } }),
      ev({ type: 'content_block_stop', index: 0 }),
      ev({ type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://nodejs.org', title: 'Node' }] } }),
      ev({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'answer' } }),
    ].flatMap((b) => parse(b));
    expect(events).toContainEqual({ type: 'web_search', id: 'srvtoolu_1', query: 'node lts', results: [{ url: 'https://nodejs.org', title: 'Node' }] });
    expect(events.some((e) => e.type === 'tool_call_delta')).toBe(false);
    expect(events).toContainEqual({ type: 'text', text: 'answer' });
    const acc = toolAccumulator();
    acc.push({ index: 0, argsDelta: '{"query":"x"}' });
    expect(acc.list()).toEqual([]);
  });

  it('renders the search as a Codex web_search_call item', async () => {
    const { codexAgent } = await import('./adapters/codex.js');
    const ctx: any = { id: 'r', created: 0, model: 'm', first: true };
    const out = codexAgent.formatStreamChunk({ type: 'web_search', id: 'srvtoolu_1', query: 'node lts', results: [{ url: 'https://nodejs.org' }] }, ctx);
    expect(out).toContain('"type":"web_search_call"');
    expect(out).toContain('"query":"node lts"');
  });
});

describe('synthesized search blocks on a real Claude upstream', () => {
  it('turns gateway-made search blocks into text, keeps real ones', async () => {
    const { stripSynthesizedSearchBlocks } = await import('./adapters/claude.js');
    const msgs = [{ role: 'assistant', content: [
      { type: 'server_tool_use', id: 'srvtoolu_asx_1', name: 'web_search', input: { query: 'q' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_asx_1', content: [{ type: 'web_search_result', url: 'https://a', title: 'A' }] },
      { type: 'server_tool_use', id: 'srvtoolu_real', name: 'web_search', input: { query: 'q' } },
      { type: 'text', text: 'answer' },
    ] }];
    const out: any = stripSynthesizedSearchBlocks(msgs);
    expect(out[0].content.map((b: any) => b.type)).toEqual(['text', 'server_tool_use', 'text']);
    expect(out[0].content[0].text).toContain('https://a');
  });
});
