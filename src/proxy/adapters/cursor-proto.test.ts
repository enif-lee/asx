import { describe, it, expect } from 'vitest';
import {
  buildAgentRunFrame,
  buildAvailableModelsRequest,
  buildKvReplies,
  buildRequestContextReply,
  buildStreamCloseControl,
  captureExecMcpCall,
  concat,
  cursorAgentBaseUrl,
  cursorRunHeaders,
  CursorRunParser,
  decodeFields,
  decodeProtobufValue,
  decodeValueMap,
  encodeField,
  encodeVarint,
  fieldBytes,
  fieldString,
  fieldVarint,
  frameMessage,
  parseAgentServerMessage,
  parseAvailableModels,
  parseCursorModelRef,
  splitCursorVariant,
  splitFrames,
  synthErrorFrame,
  synthPartialToolCall,
  synthTurnEnded,
} from './cursor-proto.js';
import { cursorBackend, flattenTranscript, resolveCursorModel } from './cursor.js';

const TOKEN = 'header.eyJzdWIiOiJ1c2VyXzEifQ.sig';

function msgOf(...parts: Uint8Array[]): Uint8Array {
  return concat(...parts);
}

describe('cursor-proto codec', () => {
  it('round-trips varint fields', () => {
    const msg = new Uint8Array([
      ...encodeField(1, 2, 'hi'),
      ...encodeField(2, 0, 300),
      ...encodeField(16, 2, 'x'.repeat(200)),
    ]);
    const fields = decodeFields(msg);
    expect(fields[0]).toMatchObject({ field: 1, wire: 2 });
    expect(fields[1]).toMatchObject({ field: 2, wire: 0, value: 300 });
    expect(fieldVarint(msg, 2)).toBe(300);
    expect(fieldString(msg, 1)).toBe('hi');
    expect(encodeVarint(300)).toEqual(Uint8Array.from([0xac, 0x02]));
  });

  it('splits connect frames and parses error frames', () => {
    const a = frameMessage(new TextEncoder().encode('aaa'), false);
    const b = frameMessage(new TextEncoder().encode('b'.repeat(100)), true);
    const err = synthErrorFrame('invalid_argument', 'nope');
    const { frames, errors, rest } = splitFrames(concat(a, b, err, new Uint8Array([0x00, 0x01])));
    expect(frames).toHaveLength(2);
    expect(new TextDecoder().decode(frames[0].payload)).toBe('aaa');
    expect(frames[1].payload).toHaveLength(100);
    expect(errors).toEqual([{ code: 'invalid_argument', message: 'nope' }]);
    expect(rest).toHaveLength(2); // partial tail preserved

    const okTrailer = new Uint8Array(7);
    okTrailer[0] = 0x02;
    okTrailer[4] = 2;
    okTrailer[5] = 0x7b; // {
    okTrailer[6] = 0x7d; // }
    expect(splitFrames(okTrailer).errors).toEqual([]);
  });

  it('decodes protobuf Value JSON (scalars, struct, list)', () => {
    const str = msgOf(encodeField(3, 2, 'Seoul'));
    expect(decodeProtobufValue(str)).toBe('Seoul');
    // struct {city: "Seoul", n: 2}
    const numVal = msgOf(encodeField(2, 0, 0)); // placeholder replaced below
    void numVal;
    const structVal = msgOf(encodeField(
      5, 2,
      msgOf(
        encodeField(1, 2, msgOf(encodeField(1, 2, 'city'), encodeField(2, 2, str))),
      ),
    ));
    expect(decodeProtobufValue(structVal)).toEqual({ city: 'Seoul' });
    // map<string, Value>
    const mapMsg = msgOf(encodeField(2, 2, msgOf(encodeField(1, 2, 'city'), encodeField(2, 2, str))));
    expect(decodeValueMap(mapMsg, 2)).toEqual({ city: 'Seoul' });
  });
});

describe('cursor model references', () => {
  it('parses bracket overrides (CLI syntax)', () => {
    expect(parseCursorModelRef('claude-opus-5[effort=high,thinking=true]')).toEqual({
      base: 'claude-opus-5',
      params: { effort: 'high', thinking: 'true' },
      hasBrackets: true,
    });
    expect(parseCursorModelRef('gpt-5-mini')).toEqual({ base: 'gpt-5-mini', params: {}, hasBrackets: false });
  });

  it('splits legacy variant slugs into base + params', () => {
    expect(splitCursorVariant('claude-opus-5-high')).toEqual({ base: 'claude-opus-5', effort: 'high', thinking: undefined, fast: undefined });
    expect(splitCursorVariant('claude-opus-5-thinking-high')).toEqual({ base: 'claude-opus-5', effort: 'high', thinking: true, fast: undefined });
    expect(splitCursorVariant('gpt-5.6-sol-low-fast')).toEqual({ base: 'gpt-5.6-sol', effort: 'low', thinking: undefined, fast: true });
    expect(splitCursorVariant('grok-4.5-fast-medium')).toEqual({ base: 'grok-4.5', effort: 'medium', thinking: undefined, fast: true });
    expect(splitCursorVariant('claude-4.6-sonnet-medium-thinking')).toEqual({ base: 'claude-4.6-sonnet', effort: 'medium', thinking: true, fast: undefined });
    expect(splitCursorVariant('gpt-5.5-extra-high')).toEqual({ base: 'gpt-5.5', effort: 'extra-high', thinking: undefined, fast: undefined });
    // flash is part of the model name, not a variant
    expect(splitCursorVariant('gemini-3.8-flash').base).toBe('gemini-3.8-flash');
    expect(splitCursorVariant('gemini-3.7-flash-low').effort).toBe('low');
    expect(splitCursorVariant('gpt-5-mini').base).toBe('gpt-5-mini');
  });
});

describe('cursor run request', () => {
  it('builds AgentClientMessage{run_request} with model + ids', () => {
    const frame = buildAgentRunFrame({
      modelId: 'claude-opus-5',
      modelParams: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
      includeHistory: false,
    });
    expect(frame[0]).toBe(0x01); // gzipped like the CLI
    const { frames } = splitFrames(frame);
    expect(frames).toHaveLength(1);
    const run = fieldBytes(frames[0].payload, 1)[0];
    expect(run).toBeTruthy();
    // action{user_message_action{user_message{text, mode}}} with no history
    const action = fieldBytes(run, 2)[0];
    const uma = fieldBytes(action, 1)[0];
    expect(fieldString(fieldBytes(uma, 1)[0], 1)).toBe('hi');
    expect(fieldVarint(fieldBytes(uma, 1)[0], 4)).toBe(2); // ASK without tools
    expect(fieldBytes(uma, 7)).toHaveLength(0);
    // requested_model{model_id, parameters[]}
    const req = fieldBytes(run, 9)[0];
    expect(fieldString(req, 1)).toBe('claude-opus-5');
    const params = fieldBytes(req, 3);
    expect(params).toHaveLength(1);
    expect(fieldString(params[0], 1)).toBe('effort');
    expect(fieldString(params[0], 2)).toBe('high');
    // ids present
    expect(fieldString(run, 5)).toMatch(/^[0-9a-f-]{36}$/);
    expect(fieldString(run, 25)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('uses AGENT mode and MCP tools when tools are present', () => {
    const frame = buildAgentRunFrame({
      modelId: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
      includeHistory: false,
    });
    const run = fieldBytes(splitFrames(frame).frames[0].payload, 1)[0];
    const uma = fieldBytes(fieldBytes(run, 2)[0], 1)[0];
    expect(fieldVarint(fieldBytes(uma, 1)[0], 4)).toBe(1); // AGENT
    const defs = fieldBytes(fieldBytes(run, 4)[0], 1);
    expect(defs).toHaveLength(1);
    expect(fieldString(defs[0], 1)).toBe('t');
    expect(fieldString(defs[0], 5)).toBe('t');
    expect(JSON.parse(fieldString(defs[0], 6)!)).toEqual({ type: 'object' });
  });

  it('sends exact CLI headers without checksum', () => {
    const h = cursorRunHeaders(TOKEN, 'req-1');
    expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(h['Content-Type']).toBe('application/connect+proto');
    expect(h['x-cursor-client-type']).toBe('cli');
    expect(h['x-cursor-client-version']).toMatch(/^cli-/);
    expect(h['x-request-id']).toBe('req-1');
    expect('x-cursor-checksum' in h).toBe(false);
    expect(cursorAgentBaseUrl()).toBe('https://agentn.global.api5.cursor.sh');
  });
});

describe('cursor run response', () => {
  function updateFrame(inner: Uint8Array): Uint8Array {
    return frameMessage(msgOf(encodeField(1, 2, inner)), false);
  }

  it('parses text deltas and turn_ended', () => {
    const text = updateFrame(msgOf(encodeField(1, 2, msgOf(encodeField(1, 2, 'hel'), encodeField(1, 2, 'lo')))));
    // Note: two field-1 strings; parser takes the first per update message.
    const items = parseAgentServerMessage(splitFrames(text).frames[0].payload);
    expect(items).toEqual([{ kind: 'text', text: 'hel' }]);
    const done = parseAgentServerMessage(splitFrames(synthTurnEnded()).frames[0].payload);
    expect(done).toEqual([{ kind: 'done' }]);
  });

  it('parses MCP tool calls from partial_tool_call', () => {
    const mcpArgs = msgOf(
      encodeField(1, 2, 'get_weather'),
      encodeField(2, 2, msgOf(
        encodeField(1, 2, 'city'),
        encodeField(2, 2, msgOf(encodeField(3, 2, 'Seoul'))),
      )),
      encodeField(3, 2, 'call_1'),
      encodeField(5, 2, 'get_weather'),
    );
    const toolCall = msgOf(encodeField(15, 2, msgOf(encodeField(1, 2, mcpArgs))));
    const partial = msgOf(
      encodeField(1, 2, 'call_1'),
      encodeField(2, 2, toolCall),
      encodeField(4, 2, 'fc_1'),
    );
    const items = parseAgentServerMessage(splitFrames(updateFrame(msgOf(encodeField(7, 2, partial)))).frames[0].payload);
    expect(items).toEqual([{ kind: 'tool', callId: 'call_1', name: 'get_weather', argsJson: '{"city":"Seoul"}', isDelta: false }]);
  });

  it('dedupes exec/transcript double delivery and splits joined ids', () => {    const parser = new CursorRunParser();
    const mcpArgs = msgOf(encodeField(5, 2, 't'), encodeField(3, 2, 'call_1\nfc_2'));
    const toolCall = msgOf(encodeField(15, 2, msgOf(encodeField(1, 2, mcpArgs))));
    const partial = msgOf(encodeField(1, 2, 'call_1\nfc_2'), encodeField(2, 2, toolCall));
    const frame = updateFrame(msgOf(encodeField(7, 2, partial)));
    const first = parser.push(frame);
    const second = parser.push(frame); // identical replay
    expect(first).toEqual([{ type: 'tool_call_delta', index: 0, id: 'call_1', name: 't', argsDelta: '{}' }]);
    expect(second).toEqual([]);
  });

  it('flushes a done event when the cursor stream closes without one', () => {
    const parser = new CursorRunParser();
    expect(parser.flush()).toEqual([{ type: 'done' }]);
    expect(parser.flush()).toEqual([]);
  });
});

describe('cursor bidi handshake', () => {
  it('answers request_context with empty success + stream_close control', () => {
    const exec = msgOf(encodeField(10, 2, msgOf(encodeField(7, 0, 1))));
    const reply = buildRequestContextReply(exec)!;
    const inner = fieldBytes(splitFrames(reply).frames[0].payload, 2)[0];
    const result = fieldBytes(inner, 10)[0];
    expect(fieldBytes(result, 1)).toHaveLength(1); // success
    const close = splitFrames(buildStreamCloseControl()).frames[0].payload;
    expect(fieldBytes(fieldBytes(close, 5)[0], 1)).toHaveLength(1);
  });

  it('acks set_blob and serves cached gets from the turn store', () => {
    const store = new Map<string, Uint8Array>();
    const bid = new TextEncoder().encode('b1');
    const data = new TextEncoder().encode('payload');
    const set = msgOf(
      encodeField(1, 0, 7),
      encodeField(3, 2, msgOf(encodeField(1, 2, bid), encodeField(2, 2, data))),
    );
    const [ack] = buildKvReplies(set, store);
    const kv = fieldBytes(splitFrames(ack).frames[0].payload, 3)[0];
    expect(fieldVarint(kv, 1)).toBe(7);
    expect(store.size).toBe(1);
    const get = msgOf(
      encodeField(1, 0, 8),
      encodeField(2, 2, msgOf(encodeField(1, 2, bid))),
    );
    const [hit] = buildKvReplies(get, store);
    const got = fieldBytes(fieldBytes(splitFrames(hit).frames[0].payload, 3)[0], 2)[0];
    expect(fieldBytes(got, 1)[0]).toEqual(data);
    // miss: empty result
    const miss = msgOf(encodeField(2, 2, msgOf(encodeField(1, 2, new TextEncoder().encode('nope')))));
    const [missReply] = buildKvReplies(miss, store);
    const missInner = fieldBytes(fieldBytes(splitFrames(missReply).frames[0].payload, 3)[0], 2)[0];
    expect(missInner).toHaveLength(0);
  });

  it('captures exec MCP calls for the update stream', () => {
    const mcpArgs = msgOf(encodeField(5, 2, 't'), encodeField(3, 2, 'call_9'));
    const exec = msgOf(encodeField(11, 2, mcpArgs));
    const call = captureExecMcpCall(exec)!;
    expect(call.callId).toBe('call_9');
    const items = parseAgentServerMessage(splitFrames(synthPartialToolCall(call)).frames[0].payload);
    expect(items[0]).toMatchObject({ kind: 'tool', name: 't' });
    expect(captureExecMcpCall(msgOf(encodeField(10, 2, new Uint8Array(0))))).toBeNull();
  });
});

describe('cursor AvailableModels exact parse', () => {
  it('parses base models with params + variants', () => {
    const model = msgOf(
      encodeField(1, 2, 'claude-opus-5'),
      encodeField(5, 0, 1),
      encodeField(18, 2, 'srv-opus-5'),
      encodeField(29, 2, msgOf(encodeField(1, 2, 'effort'))),
      encodeField(29, 2, msgOf(encodeField(1, 2, 'thinking'))),
      encodeField(30, 2, msgOf(encodeField(9, 2, 'claude-opus-5[effort=high]'))),
      encodeField(36, 2, 'claude-opus-5-high'),
    );
    const payload = msgOf(encodeField(2, 2, model));
    const [meta] = parseAvailableModels(payload);
    expect(meta.name).toBe('claude-opus-5');
    expect(meta.supportsAgent).toBe(true);
    expect(meta.serverName).toBe('srv-opus-5');
    expect(meta.paramIds).toEqual(['effort', 'thinking']);
    expect(meta.variants).toEqual(['claude-opus-5[effort=high]']);
    expect(meta.legacySlugs).toEqual(['claude-opus-5-high']);
    expect(parseAvailableModels(new Uint8Array([0xff]))).toEqual([]);
  });

  it('builds the CLI-identical models request', () => {
    expect(buildAvailableModelsRequest()).toEqual(Uint8Array.from([0x28, 0x01, 0x38, 0x01]));
  });
});

describe('cursorBackend adapter', () => {
  const CRED = JSON.stringify({ accessToken: TOKEN });

  it('builds an agent Run request with resolved model + effort params', () => {
    const up = cursorBackend.buildRequest(
      {
        model: 'claude-opus-5-high', reasoningEffort: 'low',
        messages: [{ role: 'user', content: 'hi' }], stream: true,
      } as any,
      CRED,
    );
    expect(up.url).toBe('https://agentn.global.api5.cursor.sh/agent.v1.AgentService/Run');
    expect(up.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(up.body).toBeInstanceOf(Uint8Array);
    const run = fieldBytes(splitFrames(up.body as Uint8Array).frames[0].payload, 1)[0];
    const req = fieldBytes(run, 9)[0];
    expect(fieldString(req, 1)).toBe('claude-opus-5');
    const params = fieldBytes(req, 3);
    expect(params.map((p) => [fieldString(p, 1), fieldString(p, 2)])).toEqual([['effort', 'low']]);
  });

  it('maps bracket models to base + params', () => {
    const sel = resolveCursorModel({ model: 'claude-opus-5[effort=xhigh,thinking=true]', messages: [], stream: true } as any);
    expect(sel).toEqual({ modelId: 'claude-opus-5', params: { effort: 'xhigh', thinking: 'true' }, isVariantString: false });
  });

  it('flattens system + transcript into one user message', () => {
    const text = flattenTranscript({
      system: 'be nice',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 't', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'c1', toolName: 't', content: 'ok' },
      ],
    } as any);
    expect(text).toContain('[system]\nbe nice');
    expect(text).toContain('[user]\nhi');
    expect(text).toContain('[assistant tool call: t (id c1)]');
    expect(text).toContain('[tool result t (id c1)]\nok');
    expect(text).not.toContain('[available tools');
  });

  it('leads with the MCP tool manifest when tools are declared', () => {
    const text = flattenTranscript({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'exec_command', description: 'Run shell' }],
    } as any);
    expect(text.startsWith('[available tools')).toBe(true);
    expect(text).toContain('- exec_command: Run shell');
    expect(text).toContain('ONLY these tools');
  });

  it('throws without a token', () => {
    expect(() =>
      cursorBackend.buildRequest(
        { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true } as any,
        '{}',
      ),
    ).toThrow(/no access token/);
  });

  it('exposes the h2 bidi transport hook', () => {
    expect(typeof cursorBackend.executeRequest).toBe('function');
    expect(typeof cursorBackend.createBinaryParser).toBe('function');
  });
});
