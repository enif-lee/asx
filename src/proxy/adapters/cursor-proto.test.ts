import { describe, it, expect, beforeEach } from 'vitest';
import {
  buildAgentRunFrame,
  buildAvailableModelsRequest,
  buildConversationActionFrame,
  buildExecDeclineFrame,
  buildHeartbeatFrame,
  buildKvReplies,
  buildMcpResultFrame,
  buildMcpStateFrames,
  buildNativeResultFrames,
  buildSubagentErrorFrame,
  captureExecNativeCall,
  encodeProtobufValue,
  encodeValueMap,
  execNativeCall,
  buildRequestContextReply,
  buildStreamCloseControl,
  captureExecMcpCall,
  concat,
  cursorAgentBaseUrl,
  cursorRunHeaders,
  CursorBlobStore,
  CursorRunParser,
  decodeFields,
  decodeProtobufValue,
  decodeValueMap,
  encodeField,
  encodeVarint,
  execOpField,
  fieldBytes,
  fieldString,
  fieldVarint,
  frameMessage,
  parseAgentServerMessage,
  parseAvailableModels,
  parseCursorModelRef,
  splitCursorVariant,
  splitFrames,
  stripConversationStateForSend,
  synthErrorFrame,
  synthPartialToolCall,
  synthTurnEnded,
  walkFieldsRaw,
} from './cursor-proto.js';
import {
  conversations,
  cursorBackend,
  cursorConversationKey,
  flattenTranscript,
  resetCursorConversations,
  resolveCursorModel,
  snapCursorEffort,
  transcriptHash,
} from './cursor.js';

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

  it('bounded blob store evicts oldest entries over the byte cap', () => {
    const store = new CursorBlobStore(10, 100);
    store.set('a', new Uint8Array(4));
    store.set('b', new Uint8Array(4));
    store.set('c', new Uint8Array(4)); // 12B > 10B cap -> 'a' evicted
    expect(store.has('a')).toBe(false);
    expect([...store.keys()]).toEqual(['b', 'c']);
    expect(store.totalBytes).toBe(8);
  });

  it('bounded blob store evicts by count and refreshes recency on get', () => {
    const store = new CursorBlobStore(1_000_000, 2);
    store.set('a', new Uint8Array(1));
    store.set('b', new Uint8Array(1));
    expect(store.get('a')).toBeDefined(); // touch: 'b' is now oldest
    store.set('c', new Uint8Array(1));
    expect(store.has('b')).toBe(false);
    expect(store.has('a')).toBe(true);
    expect(store.has('c')).toBe(true);
  });

  it('bounded blob store accounts for replaces, deletes, and oversized blobs', () => {
    const store = new CursorBlobStore(8, 100);
    store.set('a', new Uint8Array(6));
    store.set('a', new Uint8Array(4)); // replace: 4B, not 10B
    expect(store.totalBytes).toBe(4);
    store.set('big', new Uint8Array(9)); // alone over the cap: not stored
    expect(store.has('big')).toBe(false);
    expect(store.has('a')).toBe(true);
    store.delete('a');
    expect(store.totalBytes).toBe(0);
    store.set('x', new Uint8Array(3));
    store.clear();
    expect(store.totalBytes).toBe(0);
    expect(store.size).toBe(0);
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

describe('cursor native client frames', () => {
  it('builds mcp_result exec replies with id/exec_id correlation', () => {
    const mcpArgs = msgOf(encodeField(5, 2, 't'), encodeField(3, 2, 'call_9'));
    const exec = msgOf(
      encodeField(1, 0, 42),
      encodeField(11, 2, mcpArgs),
      encodeField(15, 2, 'exec-1'),
    );
    const call = captureExecMcpCall(exec)!;
    expect(call.msgId).toBe(42);
    expect(call.execId).toBe('exec-1');
    const frame = buildMcpResultFrame(call, 'tool output', false);
    const clientMsg = splitFrames(frame).frames[0].payload;
    const execReply = fieldBytes(clientMsg, 2)[0]; // exec_client_message
    expect(fieldVarint(execReply, 1)).toBe(42);
    expect(fieldString(execReply, 15)).toBe('exec-1');
    const result = fieldBytes(execReply, 11)[0]; // mcp_result
    const success = fieldBytes(result, 1)[0];
    const content = fieldBytes(success, 1)[0];
    expect(fieldString(fieldBytes(content, 1)[0], 1)).toBe('tool output');
  });

  it('builds subagent_result error replies with id/exec_id correlation', () => {
    const exec = msgOf(
      encodeField(1, 0, 77),
      encodeField(15, 2, 'exec-task-1'),
      encodeField(28, 2, encodeField(1, 2, 'subagent args')),
    );
    const frame = buildSubagentErrorFrame(exec, 'not available');
    const clientMsg = splitFrames(frame).frames[0].payload;
    const execReply = fieldBytes(clientMsg, 2)[0]; // exec_client_message
    expect(fieldVarint(execReply, 1)).toBe(77);
    expect(fieldString(execReply, 15)).toBe('exec-task-1');
    const result = fieldBytes(execReply, 28)[0];   // subagent_result
    const err = fieldBytes(result, 2)[0];          // SubagentResult.error
    expect(fieldString(err, 2)).toBe('not available');
  });

  it('builds conversation_action (field 4 -> 1 -> 1) and heartbeat (field 7)', () => {
    const action = splitFrames(buildConversationActionFrame('steer', true)).frames[0].payload;
    const ca = fieldBytes(action, 4)[0]; // conversation_action
    const uma = fieldBytes(ca, 1)[0];    // user_message_action
    const um = fieldBytes(uma, 1)[0];    // user_message
    expect(fieldString(um, 1)).toBe('steer');
    expect(fieldVarint(um, 4)).toBe(1); // AGENT with tools
    const hb = splitFrames(buildHeartbeatFrame()).frames[0].payload;
    expect(fieldBytes(hb, 7)).toHaveLength(1);
  });

  it('strips only the usage tree from conversation state, preserving raw fields', () => {
    // ConversationStateStructure {1: root, 5: token_details{3: keep, 4: usage_tree}, 16: subagent_states}
    const big = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]); // huge varint
    const tokenDetails = msgOf(
      encodeField(3, 2, 'keep-me'),
      encodeField(4, 2, 'usage-tree-bytes'),
      new Uint8Array([0x08, ...big]), // field 1 varint (raw passthrough test)
    );
    const subagent = msgOf(encodeField(1, 2, msgOf(
      encodeField(5, 2, msgOf(encodeField(4, 2, 'nested-tree'))),
      encodeField(9, 2, 'sub-keep'),
    )));
    const state = msgOf(
      encodeField(1, 2, 'root-json'),
      encodeField(5, 2, tokenDetails),
      encodeField(16, 2, msgOf(encodeField(1, 2, 'k'), encodeField(2, 2, subagent))),
    );
    const stripped = stripConversationStateForSend(state);
    // usage tree gone, everything else intact
    const td = fieldBytes(stripped, 5)[0];
    expect(fieldString(td, 3)).toBe('keep-me');
    expect(fieldBytes(td, 4)).toHaveLength(0);
    // big varint survived untouched
    const f1 = walkFieldsRaw(td).find((f) => f.field === 1)!;
    expect([...f1.raw]).toEqual([0x08, ...big]); // tag + varint span intact
    expect(fieldString(stripped, 1)).toBe('root-json');
    // subagent state's nested usage tree stripped too
    const entry = fieldBytes(stripped, 16)[0];
    const sub = fieldBytes(entry, 2)[0];
    const subState = fieldBytes(sub, 1)[0];
    expect(fieldBytes(fieldBytes(subState, 5)[0], 4)).toHaveLength(0);
    expect(fieldString(subState, 9)).toBe('sub-keep');
  });
});

describe('cursorBackend adapter', () => {
  const CRED = JSON.stringify({ accessToken: TOKEN });
  beforeEach(() => resetCursorConversations());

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

  it('snaps unsupported efforts to the model ladder, verbatim without one', () => {
    const grok = ['low', 'medium', 'high', 'xhigh'];
    expect(snapCursorEffort('high', grok)).toBe('high');
    expect(snapCursorEffort('max', grok)).toBe('xhigh');
    expect(snapCursorEffort('ultra', grok)).toBe('xhigh'); // ultra normalizes to max → snaps
    expect(snapCursorEffort('minimal', grok)).toBe('low');
    expect(snapCursorEffort('xhigh', undefined)).toBe('xhigh');
    expect(snapCursorEffort('minimal', ['minimal', 'low'])).toBe('minimal'); // verbatim hit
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

  it('derives a stable registry key across turns of one session', () => {
    const turn1 = {
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
    } as any;
    const turn2 = {
      system: 'sys',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
        { role: 'user', content: 'follow up' },
      ],
    } as any;
    const a = cursorConversationKey(turn1, 'muse-spark-1.3');
    const b = cursorConversationKey(turn2, 'muse-spark-1.3');
    expect(a).toBe(b);
    const other = cursorConversationKey({ system: 'sys', messages: [{ role: 'user', content: 'different' }] } as any, 'muse-spark-1.3');
    expect(other).not.toBe(a);
  });

  it('mints one wire conversation_id per conversation and reuses it', () => {
    const req = { model: 'muse-spark-1.3', messages: [{ role: 'user', content: 'hi' }], stream: true } as any;
    const up1 = cursorBackend.buildRequest(req, CRED);
    const run1 = fieldBytes(splitFrames(up1.body as Uint8Array).frames[0].payload, 1)[0];
    const cid1 = fieldString(run1, 5);
    expect(cid1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(fieldString(run1, 16)).toBe(cid1); // conversation_group_id defaults to it
    expect(fieldBytes(run1, 1)[0]).toHaveLength(0); // no checkpoint yet: empty state

    // Second turn of the same conversation: same conversation_id, same registry entry.
    const req2 = {
      model: 'muse-spark-1.3',
      messages: [...req.messages, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'next' }],
      stream: true,
    } as any;
    const up2 = cursorBackend.buildRequest(req2, CRED);
    const run2 = fieldBytes(splitFrames(up2.body as Uint8Array).frames[0].payload, 1)[0];
    expect(fieldString(run2, 5)).toBe(cid1);
    expect(conversations.size).toBe(1);

    // A different conversation gets a different minted id.
    const up3 = cursorBackend.buildRequest(
      { model: 'muse-spark-1.3', messages: [{ role: 'user', content: 'unrelated' }], stream: true } as any,
      CRED,
    );
    const run3 = fieldBytes(splitFrames(up3.body as Uint8Array).frames[0].payload, 1)[0];
    expect(fieldString(run3, 5)).not.toBe(cid1);
    expect(conversations.size).toBe(2);
  });

  it('echoes the stripped checkpoint state and sends only the tail as the action', () => {
    const req = { model: 'muse-spark-1.3', messages: [{ role: 'user', content: 'hi' }], stream: true } as any;
    const key = cursorConversationKey(req, 'muse-spark-1.3');
    cursorBackend.buildRequest(req, CRED); // creates the conv entry
    const real = conversations.get(key)!;
    // commit is done by executeRequest (untestable here) — simulate it.
    real.consumedCount = req.messages.length;
    real.consumedHash = transcriptHash(req.messages);
    real.state = msgOf(
      encodeField(1, 2, 'state-json'),
      encodeField(5, 2, msgOf(encodeField(4, 2, 'usage-tree'))),
    );
    const req2 = {
      model: 'muse-spark-1.3',
      messages: [...req.messages, { role: 'assistant', content: 'ans' }, { role: 'user', content: 'next' }],
      stream: true,
    } as any;
    const up = cursorBackend.buildRequest(req2, CRED);
    const run = fieldBytes(splitFrames(up.body as Uint8Array).frames[0].payload, 1)[0];
    expect(fieldString(run, 5)).toBe(real.conversationId);
    // conversation_state echoes the checkpoint minus the usage tree
    const sent = fieldBytes(run, 1)[0];
    expect(fieldString(sent, 1)).toBe('state-json');
    expect(fieldBytes(fieldBytes(sent, 5)[0], 4)).toHaveLength(0);
    // action carries only the new user message, no flattened transcript
    const uma = fieldBytes(fieldBytes(run, 2)[0], 1)[0];
    const um = fieldBytes(uma, 1)[0];
    expect(fieldString(um, 1)).toBe('next');
  });

  it('sends tool results as mcp_result exec replies on a live run', () => {
    const req = {
      model: 'muse-spark-1.3',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 't', description: 'd' }],
      stream: true,
    } as any;
    cursorBackend.buildRequest(req, CRED); // create conv
    const key = cursorConversationKey(req, 'muse-spark-1.3');
    const conv = conversations.get(key)!;
    conv.consumedCount = req.messages.length;
    conv.consumedHash = transcriptHash(req.messages);
    const call = {
      callId: 'call_1',
      toolCallBytes: new Uint8Array(0),
      msgId: 42,
      execId: 'exec-1',
    };
    conv.run = {
      closed: false,
      pendingCalls: new Map([['call_1', call]]),
      close() { this.closed = true; },
    } as any;
    const req2 = {
      ...req,
      messages: [
        ...req.messages,
        { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 't', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'call_1', toolName: 't', content: 'result text' },
      ],
    } as any;
    const up = cursorBackend.buildRequest(req2, CRED);
    const { frames } = splitFrames(up.body as Uint8Array);
    // Only the mcp_result frame — the assistant echo is not resent upstream.
    expect(frames).toHaveLength(1);
    const execReply = fieldBytes(frames[0].payload, 2)[0]; // exec_client_message
    expect(fieldVarint(execReply, 1)).toBe(42);
    expect(fieldString(execReply, 15)).toBe('exec-1');
    const success = fieldBytes(fieldBytes(execReply, 11)[0], 1)[0];
    expect(fieldString(fieldBytes(fieldBytes(success, 1)[0], 1)[0], 1)).toBe('result text');
    // A user message in the same tail rides along as a conversation_action.
    // Simulate delivery + commit of the previous round trip first.
    conv.run.pendingCalls.delete('call_1');
    conv.consumedCount = req2.messages.length;
    conv.consumedHash = transcriptHash(req2.messages);
    conv.run.pendingCalls.set('call_2', { ...call, callId: 'call_2' });
    const req3 = {
      ...req2,
      messages: [
        ...req2.messages,
        { role: 'assistant', content: '', toolCalls: [{ id: 'call_2', name: 't', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'call_2', content: 'r2' },
        { role: 'user', content: 'and also' },
      ],
    } as any;
    const up3 = cursorBackend.buildRequest(req3, CRED);
    const kinds = splitFrames(up3.body as Uint8Array).frames.map((f) =>
      fieldBytes(f.payload, 2).length ? 'exec' : fieldBytes(f.payload, 4).length ? 'action' : 'other');
    expect(kinds).toEqual(['exec', 'action']);
  });

  it('resets the conversation when the transcript prefix is rewritten', () => {
    const req = { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true } as any;
    cursorBackend.buildRequest(req, CRED);
    const key = cursorConversationKey(req, resolveCursorModel(req).modelId);
    const conv = conversations.get(key)!;
    const oldCid = conv.conversationId;
    // Simulate a committed first turn, then a rewritten/compacted prefix.
    conv.consumedCount = 1;
    conv.consumedHash = 'bogus';
    conv.state = new Uint8Array([1, 2, 3]);
    const up2 = cursorBackend.buildRequest(req, CRED);
    const run = fieldBytes(splitFrames(up2.body as Uint8Array).frames[0].payload, 1)[0];
    expect(fieldString(run, 5)).not.toBe(oldCid);
    expect(fieldBytes(run, 1)[0]).toHaveLength(0); // state dropped
    expect(conv.conversationId).not.toBe(oldCid);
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

describe('exec op decline', () => {
  // A native read_file op with the usual envelope metadata (id 42, exec id,
  // span_context 19, hook contexts 55) the real cursor service sends.
  const execMsg = concat(
    encodeField(1, 0, 42),
    encodeField(15, 2, 'exec-1'),
    encodeField(19, 2, encodeField(1, 2, 'span')),
    encodeField(7, 2, encodeField(1, 2, '/tmp/f')),
    encodeField(55, 2, encodeField(1, 2, 'ctx')),
  );

  it('finds the op field past envelope/meta fields', () => {
    expect(execOpField(execMsg)).toBe(7);
    expect(execOpField(encodeField(1, 0, 1))).toBeNull();
  });

  it('answers read_args with a typed read_result rejection echoing ids', () => {
    const frame = buildExecDeclineFrame(execMsg, 'tool read_file unavailable')!;
    const payload = splitFrames(frame).frames[0].payload;
    const reply = fieldBytes(payload, 2)[0]; // AgentClientMessage{2: exec_client_message}
    expect(fieldVarint(reply, 1)).toBe(42); // msg id echoed
    expect(fieldString(reply, 15)).toBe('exec-1');
    const readResult = fieldBytes(reply, 7)[0]; // read_result
    const rejected = fieldBytes(readResult, 3)[0]; // rejected variant
    expect(fieldString(rejected, 2)).toContain('read_file');
  });

  it('falls back to a generic error oneof for ops without a table entry', () => {
    const weird = concat(encodeField(1, 0, 7), encodeField(40, 2, encodeField(1, 2, 'x')));
    const frame = buildExecDeclineFrame(weird, 'nope')!;
    const reply = fieldBytes(splitFrames(frame).frames[0].payload, 2)[0];
    const result = fieldBytes(reply, 40)[0];
    const error = fieldBytes(result, 2)[0]; // generic error variant
    expect(fieldString(error, 1)).toBe('nope');
  });

  it('returns null when the message carries no op field', () => {
    expect(buildExecDeclineFrame(encodeField(19, 2, 'x'), 'm')).toBeNull();
  });
});

describe('native exec ops through agent tools', () => {
  const CLAUDE_TOOLS = [
    { name: 'Bash', parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' }, timeout: { type: 'number' } } } },
    { name: 'Read', parameters: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } } } },
  ];
  const exec = (opField: number, args: Uint8Array) => concat(
    encodeField(1, 0, 42),
    encodeField(15, 2, 'exec-9'),
    encodeField(opField, 2, args),
  );
  // ShellArgs {1 command, 2 working_directory, 15 description}
  const shellArgs = concat(encodeField(1, 2, 'npm test'), encodeField(2, 2, '/repo'), encodeField(15, 2, 'run tests'));
  const replies = (frames: Uint8Array[]) => frames.map((f) => splitFrames(f).frames[0].payload);

  it('decodes exec args into canonical calls', () => {
    expect(execNativeCall(exec(2, shellArgs))).toEqual({
      opField: 2, call: { op: 'shell', command: 'npm test', cwd: '/repo', timeoutMs: undefined, description: 'run tests' },
    });
    const grep = concat(encodeField(1, 2, 'foo'), encodeField(4, 2, 'content'), encodeField(8, 0, 1));
    expect(execNativeCall(exec(5, grep))?.call).toMatchObject({ op: 'grep', pattern: 'foo', mode: 'content', caseInsensitive: true });
    expect(execNativeCall(exec(28, new Uint8Array(0)))).toBeNull(); // subagent: no canonical form
  });

  it('treats a pattern-less grep (Cursor glob tool, seen live) as a file search', () => {
    const glob = concat(encodeField(2, 2, '/repo/src'), encodeField(3, 2, '**/*'), encodeField(4, 2, 'files_with_matches'), encodeField(14, 2, 'tool_x'));
    const call = captureExecNativeCall(exec(5, glob), CLAUDE_TOOLS as any)!;
    expect(call.native?.plan.call).toMatchObject({ op: 'grep', pattern: undefined, glob: '**/*', mode: 'files_with_matches' });
    expect(JSON.parse(call.native!.plan.arguments).command).toBe("rg --files --color never --glob '**/*' -- '/repo/src'");
    const res = fieldBytes(fieldBytes(replies(buildNativeResultFrames(call, '/repo/src/a.ts\n/repo/src/b.ts\n', false))[0], 2)[0], 5)[0];
    const files = fieldBytes(fieldBytes(fieldBytes(fieldBytes(res, 1)[0], 4)[0], 2)[0], 2)[0];
    expect(fieldBytes(files, 1).map((b) => new TextDecoder().decode(b))).toEqual(['/repo/src/a.ts', '/repo/src/b.ts']);
  });

  it('emits the op downstream as a call to the agent tool', () => {
    const call = captureExecNativeCall(exec(14, shellArgs), CLAUDE_TOOLS as any)!;
    expect(call.callId).toBe('asxn_exec-9');
    expect(call.native?.plan.tool).toBe('Bash');
    const events = new CursorRunParser().push(synthPartialToolCall(call));
    expect(events).toEqual([{
      type: 'tool_call_delta', index: 0, id: 'asxn_exec-9', name: 'Bash',
      argsDelta: JSON.stringify({ command: "cd '/repo' && npm test", description: 'run tests' }),
    }]);
    expect(captureExecNativeCall(exec(14, shellArgs), [])).toBeNull();
  });

  it('answers shell with a typed success/failure and stream_close', () => {
    const call = captureExecNativeCall(exec(2, shellArgs), CLAUDE_TOOLS as any)!;
    const [reply, close] = replies(buildNativeResultFrames(call, 'Exit code 3\nfailed', true));
    const msg = fieldBytes(reply, 2)[0];
    expect(fieldVarint(msg, 1)).toBe(42);
    expect(fieldString(msg, 15)).toBe('exec-9');
    const failure = fieldBytes(fieldBytes(msg, 2)[0], 2)[0]; // shell_result.failure
    expect(fieldString(failure, 1)).toBe('npm test');
    expect(fieldVarint(failure, 3)).toBe(3);
    expect(fieldString(failure, 5)).toBe('failed');
    expect(fieldVarint(fieldBytes(fieldBytes(close, 5)[0], 1)[0], 1)).toBe(42); // stream_close{id}
  });

  it('answers shell_stream with start / stdout / exit events', () => {
    const call = captureExecNativeCall(exec(14, shellArgs), CLAUDE_TOOLS as any)!;
    const payloads = replies(buildNativeResultFrames(call, 'ok\n', false));
    const events = payloads.slice(0, -1).map((p) => fieldBytes(fieldBytes(p, 2)[0], 14)[0]);
    expect(events.map((e) => decodeFields(e)[0].field)).toEqual([4, 1, 3]);
    expect(fieldString(fieldBytes(events[1], 1)[0], 1)).toBe('ok\n');
    const exit = fieldBytes(events[2], 3)[0];
    expect(fieldVarint(exit, 1)).toBe(0);
    expect(fieldString(exit, 2)).toBe('/repo');
  });

  it('answers read with content (gutter stripped) or file_not_found', () => {
    const call = captureExecNativeCall(exec(7, encodeField(1, 2, '/repo/a.ts')), CLAUDE_TOOLS as any)!;
    expect(call.native?.plan.tool).toBe('Read');
    const ok = fieldBytes(fieldBytes(replies(buildNativeResultFrames(call, '     1\tconst a = 1;', false))[0], 2)[0], 7)[0];
    expect(fieldString(fieldBytes(ok, 1)[0], 2)).toBe('const a = 1;');
    const missing = fieldBytes(fieldBytes(replies(buildNativeResultFrames(call, 'File does not exist.', true))[0], 2)[0], 7)[0];
    expect(fieldString(fieldBytes(missing, 4)[0], 1)).toBe('/repo/a.ts');
  });

  it('answers grep content mode with per-file matches; rg exit 1 is an empty success', () => {
    const call = captureExecNativeCall(exec(5, concat(encodeField(1, 2, 'foo'), encodeField(4, 2, 'content'))), CLAUDE_TOOLS as any)!;
    expect(call.native?.plan.tool).toBe('Bash');
    const res = fieldBytes(fieldBytes(replies(buildNativeResultFrames(call, './a.ts:3:foo()\n./a.ts:9:foo(1)', false))[0], 2)[0], 5)[0];
    const success = fieldBytes(res, 1)[0];
    const entry = fieldBytes(success, 4)[0]; // workspace_results map entry
    const content = fieldBytes(fieldBytes(entry, 2)[0], 3)[0];
    const file = fieldBytes(content, 1)[0];
    expect(fieldString(file, 1)).toBe('./a.ts');
    expect(fieldBytes(file, 2).map((m) => [fieldVarint(m, 1), fieldString(m, 2)])).toEqual([[3, 'foo()'], [9, 'foo(1)']]);
    const empty = fieldBytes(fieldBytes(replies(buildNativeResultFrames(call, 'Exit code 1\n', true))[0], 2)[0], 5)[0];
    expect(fieldBytes(empty, 1)).toHaveLength(1);
  });

  it('answers mcp_state with the declared tools as one server', () => {
    const [reply] = replies(buildMcpStateFrames(exec(36, new Uint8Array(0)), [{ name: 'Bash', description: 'run' }]));
    const server = fieldBytes(fieldBytes(fieldBytes(fieldBytes(reply, 2)[0], 36)[0], 1)[0], 1)[0];
    expect(fieldString(server, 1)).toBe('asx');
    expect(fieldString(fieldBytes(server, 5)[0], 5)).toBe('Bash');
  });

  it('round-trips nested JSON through protobuf Value maps', () => {
    const obj = { a: 'x', n: 3, b: false, l: [1, 'y'], o: { k: null } };
    expect(decodeValueMap(encodeValueMap(obj, 2), 2)).toEqual(obj);
    expect(decodeProtobufValue(encodeProtobufValue('s'))).toBe('s');
  });

  it('cursorBackend answers a pending native call with its typed result', () => {
    resetCursorConversations();
    const CRED = JSON.stringify({ accessToken: TOKEN });
    const req = { model: 'muse-spark-1.3', messages: [{ role: 'user', content: 'hi' }], tools: CLAUDE_TOOLS, stream: true } as any;
    cursorBackend.buildRequest(req, CRED);
    const conv = conversations.get(cursorConversationKey(req, 'muse-spark-1.3'))!;
    conv.consumedCount = 1;
    conv.consumedHash = transcriptHash(req.messages);
    const call = captureExecNativeCall(exec(2, shellArgs), CLAUDE_TOOLS as any)!;
    conv.run = { closed: false, pendingCalls: new Map([[call.callId, call]]), close() { this.closed = true; } } as any;
    const up = cursorBackend.buildRequest({
      ...req,
      messages: [
        ...req.messages,
        { role: 'assistant', content: '', toolCalls: [{ id: call.callId, name: 'Bash', arguments: '{}' }] },
        { role: 'tool', toolCallId: call.callId, content: 'all passed' },
      ],
    }, CRED);
    const payloads = splitFrames(up.body as Uint8Array).frames.map((f) => f.payload);
    const success = fieldBytes(fieldBytes(fieldBytes(payloads[0], 2)[0], 2)[0], 1)[0];
    expect(fieldString(success, 5)).toBe('all passed');
    expect(fieldBytes(payloads[1], 5)).toHaveLength(1); // stream_close
  });
});
