import { describe, expect, it, vi } from 'vitest';
import { pickAgent, pickBackend } from './index.js';
import { grokBackend } from './grok.js';
import {
  DEVIN_FINGERPRINT_HEX_LEN,
  decodeDevinSignature,
  devinBackend,
  devinMessagesFromCommon,
  devinSessionId,
  devinToolsFromCommon,
  encodeDevinChatRequest,
  resetDevinSessionTurnIndex,
  sanitizeDevinToolsForRetry,
  scrubDevinScreenedText,
} from './devin.js';
import { devinAgent } from './devin-agent.js';
import { DEVIN_CHAT_PATH } from '../../providers/devin.js';
import type { CommonRequest } from '../types.js';
import {
  decodeFields,
  encodeField,
  fieldBytes,
  fieldString,
  fieldVarint,
  frameMessage,
} from './cursor-proto.js';

const grokReq: CommonRequest = {
  model: 'grok-4.5',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
};

const devinReq: CommonRequest = {
  model: 'adaptive',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
};

const TOML = [
  'windsurf_api_key = "devin-session-test-key"',
  'api_server_url = "https://server.codeium.com"',
  '',
].join('\n');

function topStrings(payload: Uint8Array, num: number): string[] {
  return decodeFields(payload)
    .filter((f) => f.field === num && f.wire === 2)
    .map((f) => new TextDecoder().decode(f.value as Uint8Array));
}

/** First submessage at top-level field `num` (request f1 metadata, f15 session). */
function topMsg(payload: Uint8Array, num: number): Uint8Array {
  return decodeFields(payload).find((f) => f.field === num && f.wire === 2)!.value as Uint8Array;
}

/** A Connect trailer frame carrying a JSON error payload. */
function trailerFrame(code: string, message: string): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify({ error: { code, message } }));
  const header = new Uint8Array(5);
  header[0] = 0x02;
  header[1] = (payload.length >>> 24) & 0xff;
  header[2] = (payload.length >>> 16) & 0xff;
  header[3] = (payload.length >>> 8) & 0xff;
  header[4] = payload.length & 0xff;
  return new Uint8Array([...header, ...payload]);
}

/** A clean Connect end trailer (`{}`). */
function cleanTrailerFrame(): Uint8Array {
  const header = new Uint8Array(5);
  header[0] = 0x02;
  header[4] = 2;
  return new Uint8Array([...header, 0x7b, 0x7d]);
}

function streamResponse(body: Uint8Array, status = 200): Response {
  return new Response(
    new ReadableStream<Uint8Array>({ start(c) { c.enqueue(body); c.close(); } }),
    { status },
  );
}

describe('pickBackend grok + devin', () => {
  it('resolves grok and builds a chat-completions request', () => {
    expect(pickBackend('grok')).toBe(grokBackend);
    const jwt = 'eyJhbGciOiJub25lIn0.payload.sig';
    const oidc = pickBackend('grok')!.buildRequest(grokReq, jwt);
    expect(oidc.url).toContain('cli-chat-proxy.grok.com/v1/chat/completions');
    expect(JSON.parse(oidc.body as string).model).toBe('grok-4.5');
    const sse = grokBackend.parseStreamChunk([
      'data: {"choices":[{"delta":{"content":"hello"}}]}',
      'data: {"choices":[{"finish_reason":"stop"}]}',
    ].join('\n'));
    expect(sse).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'done', finishReason: 'stop' },
    ]);

    const api = grokBackend.buildRequest(grokReq, 'xai-test-key');
    expect(api.url).toBe('https://api.x.ai/v1/chat/completions');
    expect(api.headers.Authorization).toBe('Bearer xai-test-key');
  });

  it('resolves devin and builds a binary proto GetChatMessage request', () => {
    expect(pickAgent('devin')).toBe(devinAgent);
    expect(pickBackend('devin')).toBe(devinBackend);
    const built = pickBackend('devin')!.buildRequest(devinReq, TOML);
    expect(built.url).toBe(`https://server.codeium.com${DEVIN_CHAT_PATH}`);
    expect(built.headers['Connect-Protocol-Version']).toBe('1');
    expect(built.headers['Content-Type']).toBe('application/connect+proto');

    // Single Connect frame (flag 0x00) wrapping the ChatMessageRequest proto.
    const raw = built.body as Uint8Array;
    expect(raw[0]).toBe(0x00);
    const len = (raw[1] << 24) | (raw[2] << 16) | (raw[3] << 8) | raw[4];
    expect(len).toBe(raw.length - 5);
    const req = raw.slice(5);

    // f21 carries the model variant id as a plain string.
    expect(topStrings(req, 21)).toEqual(['adaptive']);
    // f2 is the system prompt string.
    expect(topStrings(req, 2)).toEqual(['']);
    // f3 carries the user turn; f15/f16 carry a fresh session.
    const msgs = decodeFields(req).filter((f) => f.field === 3 && f.wire === 2);
    expect(msgs).toHaveLength(1);
    expect(fieldString(msgs[0].value as Uint8Array, 3)).toBe('hi');
    expect(topStrings(req, 16)).toHaveLength(1);
    // f1 metadata embeds the session key.
    const meta = decodeFields(req).find((f) => f.field === 1 && f.wire === 2)!.value as Uint8Array;
    expect(fieldString(meta, 3)).toBe('devin-session-test-key');

    const withTools = pickBackend('devin')!.buildRequest({
      ...devinReq,
      system: 'be brief',
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    }, TOML);
    const toolReq = (withTools.body as Uint8Array).slice(5);
    expect(topStrings(toolReq, 2)).toEqual(['be brief']);
    const tools = decodeFields(toolReq).filter((f) => f.field === 10 && f.wire === 2);
    expect(tools).toHaveLength(1);
    const toolBytes = tools[0].value as Uint8Array;
    expect(fieldString(toolBytes, 1)).toBe('read_file');
    expect(fieldString(toolBytes, 2)).toBe('Read a file');
    expect(JSON.parse(fieldString(toolBytes, 3)!)).toEqual({ type: 'object', properties: { path: { type: 'string' } } });

    expect(devinMessagesFromCommon({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }))
      .toEqual([{ role: 'user', content: 'hi', source: 1 }]);
    expect(devinToolsFromCommon(undefined)).toBeUndefined();
  });

  it('paraphrases Codex unified-exec tool docs the upstream MCP screen rejects', () => {
    // Verbatim these two f10 descriptions answer `permission_denied: Unable to
    // process request due to an MCP configuration issue.` for the whole turn.
    const tools = devinToolsFromCommon([
      { name: 'exec_command', description: 'Runs a command in a PTY, returning output or a session ID for ongoing interaction.' },
      { name: 'write_stdin', description: 'Writes characters to an existing unified exec session and returns recent output.' },
      { name: 'update_plan', description: 'Updates the task plan.' },
    ])!;
    expect(tools[0].description).toBe('Runs a command in a terminal, returning output or a session identifier for ongoing interaction.');
    expect(tools[1].description).toBe('Writes input to an existing command session and returns recent output.');
    expect(tools[2].description).toBe('Updates the task plan.');
  });

  it('sends a Devin effort variant on f21 instead of a collapsed picker base', () => {
    const built = pickBackend('devin')!.buildRequest({ ...devinReq, model: 'grok-4-6' }, TOML);
    const req = (built.body as Uint8Array).slice(5);
    expect(topStrings(req, 21)).toEqual(['grok-4-6-medium']);
    const swe = pickBackend('devin')!.buildRequest({ ...devinReq, model: 'swe-2' }, TOML);
    expect(topStrings((swe.body as Uint8Array).slice(5), 21)).toEqual(['swe-2-medium']);
  });

  it('honors request reasoningEffort on the Devin f21 variant', () => {
    const built = pickBackend('devin')!.buildRequest({
      ...devinReq, model: 'grok-4-6', reasoningEffort: 'low',
    }, TOML);
    expect(topStrings((built.body as Uint8Array).slice(5), 21)).toEqual(['grok-4-6-low']);
  });

  it('snaps SWE 2 low onto a variant Devin accepts', () => {
    const built = pickBackend('devin')!.buildRequest({
      ...devinReq, model: 'swe-2', reasoningEffort: 'low',
    }, TOML);
    expect(topStrings((built.body as Uint8Array).slice(5), 21)).toEqual(['swe-2-medium']);
  });

  it('round-trips the encoded request through the proto decoder', () => {
    const bytes = encodeDevinChatRequest(
      { model: 'swe-1-7-lightning', system: 's', messages: [{ role: 'user', content: 'hey' }], stream: true },
      'k',
      'swe-1-7-lightning',
    );
    expect(topStrings(bytes, 21)).toEqual(['swe-1-7-lightning']);
    expect(fieldVarint(bytes, 7)).toBe(5);
    expect(fieldVarint(bytes, 20)).toBe(1);
  });

  it('parses proto ChatMessageResponse tool calls on f6', () => {
    const parser = devinBackend.createBinaryParser!();
    const call = Buffer.concat([
      encodeField(1, 2, 'functions.read:0'),
      encodeField(2, 2, 'read'),
      encodeField(3, 2, '{"path":"package.json"}'),
    ]);
    const payload = Buffer.concat([
      encodeField(9, 2, 'calling read'),
      encodeField(6, 2, call),
    ]);
    const evs = [...parser.push(frameMessage(payload)), ...parser.flush()];
    expect(evs.filter((e) => e.type === 'tool_call')).toEqual([{
      type: 'tool_call',
      id: 'functions.read:0',
      name: 'read',
      arguments: '{"path":"package.json"}',
    }]);
    expect(evs.some((e) => e.type === 'done')).toBe(true);
  });

  it('streams Claude-style f6 tool argument shards into tool_call_delta', () => {
    const parser = devinBackend.createBinaryParser!();
    const start = Buffer.concat([
      encodeField(1, 2, 'toolu_01abc'),
      encodeField(2, 2, 'read'),
    ]);
    const evs = [
      ...parser.push(frameMessage(Buffer.concat([encodeField(6, 2, start)]))),
      ...parser.push(frameMessage(Buffer.concat([encodeField(6, 2, Buffer.concat([encodeField(3, 2, '{"file_path":"package')]))]))),
      ...parser.push(frameMessage(Buffer.concat([encodeField(6, 2, Buffer.concat([encodeField(3, 2, '.json"}')]))]))),
      ...parser.flush(),
    ];
    expect(evs.filter((e) => e.type === 'tool_call_delta')).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'toolu_01abc', name: 'read' },
      { type: 'tool_call_delta', index: 0, argsDelta: '{"file_path":"package' },
      { type: 'tool_call_delta', index: 0, argsDelta: '.json"}' },
    ]);
  });

  it('parses proto ChatMessageResponse frames (f9 thinking, f3 answer)', () => {
    const parser = devinBackend.createBinaryParser!();
    const payload = Buffer.concat([
      encodeField(9, 2, 'thinking out loud'),
      encodeField(9, 2, ' more'),
      encodeField(3, 2, 'PONG'),
    ]);
    const evs = [...parser.push(frameMessage(payload)), ...parser.flush()];
    expect(evs.filter((e) => e.type === 'thinking_delta').map((e: any) => e.text).join(''))
      .toBe('thinking out loud more');
    expect(evs.filter((e) => e.type === 'text')).toEqual([{ type: 'text', text: 'PONG' }]);
    expect(evs.some((e) => e.type === 'done')).toBe(true);
  });

  it('surfaces Connect trailer resource_exhausted as an error event', () => {
    const parser = devinBackend.createBinaryParser!();
    const payload = new TextEncoder().encode(JSON.stringify({
      error: { code: 'resource_exhausted', message: 'quota' },
    }));
    const header = new Uint8Array(5);
    header[0] = 0x02;
    header[4] = payload.length;
    const evs = [...parser.push(header), ...parser.push(payload), ...parser.flush()];
    expect(evs.some((e) => e.type === 'error' && String((e as any).message).includes('resource_exhausted'))).toBe(true);
  });

  it('emits done on a clean Connect end trailer without waiting for socket close', () => {
    const parser = devinBackend.createBinaryParser!();
    const text = frameMessage(encodeField(3, 2, 'PONG'));
    const trailer = new Uint8Array(5);
    trailer[0] = 0x02;
    trailer[4] = 2; // "{}"
    const evs = [
      ...parser.push(text),
      ...parser.push(trailer),
      ...parser.push(new TextEncoder().encode('{}')),
    ];
    // The trailer completes the RPC — done arrives on push, before flush(),
    // so a server that lingers the response open cannot stall the turn.
    expect(evs.some((e) => e.type === 'done')).toBe(true);
    expect(parser.flush().filter((e) => e.type === 'done')).toHaveLength(0);
    expect(evs.filter((e) => e.type === 'done')).toHaveLength(1);
  });

  it('reuses a stable session id across turns of one conversation', () => {
    const a = encodeDevinChatRequest(
      { model: 'swe-2', messages: [{ role: 'user', content: 'analyze this project' }], stream: true },
      'k', 'swe-2-medium',
    );
    const b = encodeDevinChatRequest(
      { model: 'swe-2', messages: [
        { role: 'user', content: 'analyze this project' },
        { role: 'assistant', content: 'analysis…' },
        { role: 'user', content: 'continue' },
      ], stream: true },
      'k', 'swe-2-medium',
    );
    expect(topStrings(a, 16)).toEqual(topStrings(b, 16));
    const other = encodeDevinChatRequest(
      { model: 'swe-2', messages: [{ role: 'user', content: 'different chat' }], stream: true },
      'k', 'swe-2-medium',
    );
    expect(topStrings(other, 16)).not.toEqual(topStrings(a, 16));
  });

  it('does not duplicate the system prompt into the flat transcript', () => {
    const bytes = encodeDevinChatRequest(
      { model: 'swe-2', system: 'be brief', messages: [{ role: 'user', content: 'hi' }], stream: true },
      'k', 'swe-2-medium',
    );
    expect(topStrings(bytes, 2)).toEqual(['be brief']);
    const msgs = decodeFields(bytes).filter((f) => f.field === 3 && f.wire === 2);
    expect(msgs).toHaveLength(1);
    expect(fieldString(msgs[0].value as Uint8Array, 3)).toBe('hi');
  });

  it('sends the devin-cli wire fingerprint headers (D1)', () => {
    const built = devinBackend.buildRequest(devinReq, TOML);
    expect(built.headers.Authorization).toBe('Basic devin-session-test-key-devin-session-test-key');
    expect(built.headers.Accept).toBe('*/*');
    expect(built.headers['Sentry-Trace']).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-1$/);
    expect(built.headers['User-Agent']).toBeUndefined();
    expect(Object.keys(built.headers).some((h) => h.toLowerCase() === 'user-agent')).toBe(false);
    // A fresh trace id per request.
    const again = devinBackend.buildRequest(devinReq, TOML);
    expect(again.headers['Sentry-Trace']).not.toBe(built.headers['Sentry-Trace']);
  });

  it('embeds a stable 732-hex device fingerprint in metadata f31 (D2)', () => {
    const req = (built: { body: string | Uint8Array }) => (built.body as Uint8Array).slice(5);
    const a = devinBackend.buildRequest(devinReq, TOML);
    const meta = topMsg(req(a), 1);
    const fp = fieldString(meta, 31)!;
    expect(fp).toMatch(/^[0-9a-f]+$/);
    expect(fp).toHaveLength(DEVIN_FINGERPRINT_HEX_LEN);
    expect(fieldString(meta, 1)).toBe('devin-cli');
    expect(fieldString(meta, 2)).toBe('3000.10.21');
    expect(fieldString(meta, 7)).toBe('3000.10.21');
    expect(fieldString(meta, 4)).toBe('en');
    expect(fieldString(meta, 5)).toBe(process.platform === 'win32' ? 'windows' : process.platform);
    expect(fieldString(meta, 12)).toBe('chisel');
    expect(fieldString(meta, 28)).toBe('chisel');
    // Per-credential stable: same key → same device; other key → other device.
    const b = devinBackend.buildRequest({ ...devinReq, messages: [{ role: 'user', content: 'other' }] }, TOML);
    expect(fieldString(topMsg(req(b), 1), 31)).toBe(fp);
    const c = devinBackend.buildRequest(devinReq, 'windsurf_api_key = "another-key"');
    expect(fieldString(topMsg(req(c), 1), 31)).not.toBe(fp);
  });

  it('counts per-session turns on f15.2 and marks user-turn boundaries with f15.4=14 (D3)', () => {
    const req: CommonRequest = {
      model: 'swe-2',
      messages: [{ role: 'user', content: 'turn-counter-test unique seed' }],
      stream: true,
    };
    const session = devinSessionId(req, 'swe-2-medium');
    resetDevinSessionTurnIndex(session);
    const f15a = topMsg(encodeDevinChatRequest(req, 'k', 'swe-2-medium'), 15);
    expect(fieldString(f15a, 1)).toBe(session);
    expect(fieldVarint(f15a, 2)).toBeUndefined(); // first request: 0 is omitted
    expect(fieldVarint(f15a, 3)).toBe(4);
    expect(fieldVarint(f15a, 4)).toBe(14); // ends on a user turn
    const second: CommonRequest = {
      ...req,
      messages: [
        { role: 'user', content: 'turn-counter-test unique seed' },
        { role: 'assistant', content: 'ack' },
        { role: 'user', content: 'next' },
      ],
    };
    const f15b = topMsg(encodeDevinChatRequest(second, 'k', 'swe-2-medium'), 15);
    expect(fieldVarint(f15b, 2)).toBe(1);
    expect(fieldVarint(f15b, 4)).toBe(14);
    // A different conversation keeps its own counter.
    const other = topMsg(encodeDevinChatRequest(
      { model: 'swe-2', messages: [{ role: 'user', content: 'another session' }], stream: true },
      'k', 'swe-2-medium',
    ), 15);
    expect(fieldVarint(other, 2)).toBeUndefined();
  });

  it('encodes tool calls and tool results as structured prompt fields, not text', () => {
    // Flattening calls to `Bash({...})` text taught swe-2 to emit pseudo tool
    // calls as plain text — the turn ended with no real tool call and the
    // session died early. The wire carries them structurally instead.
    const req = {
      model: 'swe-2',
      stream: true,
      messages: [
        { role: 'user', content: 'structured-tc seed' },
        { role: 'assistant', content: 'checking', toolCalls: [{ id: 'call_1', name: 'Bash', arguments: '{"command":"ls"}' }] },
        { role: 'tool', content: 'file.ts', toolCallId: 'call_1' },
        { role: 'user', content: 'go on' },
      ],
    } as any;
    const payload = encodeDevinChatRequest(req, 'k', 'swe-2-medium');
    const msgs = decodeFields(payload)
      .filter((f) => f.field === 3 && f.wire === 2)
      .map((f) => f.value as Uint8Array);
    expect(msgs).toHaveLength(4);
    expect(fieldVarint(msgs[0], 2)).toBe(1); // user
    // assistant: source 2, text only its content, calls on f6 {1 id,2 name,3 args}
    expect(fieldVarint(msgs[1], 2)).toBe(2);
    expect(fieldString(msgs[1], 3)).toBe('checking');
    const tcs = decodeFields(msgs[1]).filter((f) => f.field === 6 && f.wire === 2);
    expect(tcs).toHaveLength(1);
    expect(fieldString(tcs[0].value as Uint8Array, 1)).toBe('call_1');
    expect(fieldString(tcs[0].value as Uint8Array, 2)).toBe('Bash');
    expect(fieldString(tcs[0].value as Uint8Array, 3)).toBe('{"command":"ls"}');
    // tool result: source 4, call id on f7, content untouched
    expect(fieldVarint(msgs[2], 2)).toBe(4);
    expect(fieldString(msgs[2], 7)).toBe('call_1');
    expect(fieldString(msgs[2], 3)).toBe('file.ts');
  });

  it('keeps a tool-call-only assistant turn (no text content) on the wire', () => {
    const req = {
      model: 'swe-2',
      stream: true,
      messages: [
        { role: 'user', content: 'tc-only seed' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c9', name: 'Read', arguments: '{}' }] },
        { role: 'tool', content: 'x', toolCallId: 'c9' },
      ],
    } as any;
    const msgs = decodeFields(encodeDevinChatRequest(req, 'k', 'swe-2-medium'))
      .filter((f) => f.field === 3 && f.wire === 2)
      .map((f) => f.value as Uint8Array);
    expect(msgs).toHaveLength(3);
    expect(fieldVarint(msgs[1], 2)).toBe(2);
    expect(decodeFields(msgs[1]).filter((f) => f.field === 6)).toHaveLength(1);
    expect(fieldVarint(msgs[2], 2)).toBe(4);
  });

  it('re-interleaves grouped parallel calls so each result follows its call turn', () => {
    // Codex batches parallel calls then all outputs (A,A,T,T). The upstream
    // rejects a tool result that does not immediately follow the assistant
    // turn carrying its call with `invalid_argument`, so the encoder pulls
    // each result forward. Verified live: grouped ordering fails, interleaved
    // ordering completes.
    const req = {
      model: 'swe-2',
      stream: true,
      messages: [
        { role: 'user', content: 'parallel seed' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'a1', name: 'Bash', arguments: '{"command":"ls"}' }] },
        { role: 'assistant', content: '', toolCalls: [{ id: 'a2', name: 'Read', arguments: '{}' }] },
        { role: 'tool', content: 'r1', toolCallId: 'a1' },
        { role: 'tool', content: 'r2', toolCallId: 'a2' },
        { role: 'user', content: 'next' },
      ],
    } as any;
    const msgs = decodeFields(encodeDevinChatRequest(req, 'k', 'swe-2-medium'))
      .filter((f) => f.field === 3 && f.wire === 2)
      .map((f) => f.value as Uint8Array);
    expect(msgs).toHaveLength(6);
    const shape = msgs.map((m) => ({
      source: fieldVarint(m, 2),
      callId: fieldString(m, 7),
      calls: decodeFields(m).filter((f) => f.field === 6).map((f) => fieldString(f.value as Uint8Array, 1)),
    }));
    expect(shape).toEqual([
      { source: 1, callId: undefined, calls: [] },
      { source: 2, callId: undefined, calls: ['a1'] },
      { source: 4, callId: 'a1', calls: [] },
      { source: 2, callId: undefined, calls: ['a2'] },
      { source: 4, callId: 'a2', calls: [] },
      { source: 1, callId: undefined, calls: [] },
    ]);
  });

  it('leaves dangling tool results in place instead of dropping them', () => {
    const req = {
      model: 'swe-2',
      stream: true,
      messages: [
        { role: 'user', content: 'dangling seed' },
        { role: 'tool', content: 'orphan', toolCallId: 'missing' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'b1', name: 'Bash', arguments: '{}' }] },
      ],
    } as any;
    const msgs = decodeFields(encodeDevinChatRequest(req, 'k', 'swe-2-medium'))
      .filter((f) => f.field === 3 && f.wire === 2)
      .map((f) => f.value as Uint8Array);
    expect(msgs).toHaveLength(3);
    expect(fieldVarint(msgs[1], 2)).toBe(4);
    expect(fieldString(msgs[1], 7)).toBe('missing');
  });

  it('scrubs apply_patch tool-doc triggers and billing-header lines (D4)', () => {
    expect(scrubDevinScreenedText('Input type is FREEFORM text')).toBe('Input type is free-form text');
    expect(scrubDevinScreenedText('Apply edits. Do not wrap the patch in JSON. Done.'))
      .toBe('Apply edits. pass the patch text directly as the tool input. Done.');
    expect(scrubDevinScreenedText('line one\nx-anthropic-billing-header: cc_version=1.2; cc_entrypoint=cli;\nline two'))
      .toBe('line one\nline two');
    // Codex TUI escalation doc trigger (bisected live): keep the approval ask.
    expect(scrubDevinScreenedText('asking the user if they want to allow the action in `justification` parameter.'))
      .toBe('asking the user to approve the action in `justification` parameter.');
    // Cursor agent-local system-prompt + parameter-schema triggers (bisected
    // live on swe-2 — the screen also reads parameter description JSON).
    expect(scrubDevinScreenedText('Defaults to Cursor workspace root.')).toBe('Defaults to the workspace root.');
    expect(scrubDevinScreenedText("Should be STRICTLY one of these: 'python'")).toBe("Must be one of: 'python'");
    expect(scrubDevinScreenedText('Use specialized tools instead of terminal commands when possible, as this provides a better user experience.'))
      .toBe('Prefer the dedicated tools over terminal commands where possible, as this provides a better user experience.');
    expect(scrubDevinScreenedText('There is one text file for each terminal the user has running. They are named $id.txt (e.g. 3.txt).'))
      .toBe('Each terminal the user has running maps to a text file named <id>.txt.');
  });

  it('parses response f7 usage into COMMON usage events (D7)', () => {
    const parser = devinBackend.createBinaryParser!();
    const usage = Buffer.concat([
      encodeField(2, 0, 120),  // prompt
      encodeField(4, 0, 30),   // extra prompt context (additive)
      encodeField(3, 0, 42),   // completion
      encodeField(5, 0, 50),   // cached
    ]);
    const evs = [
      ...parser.push(frameMessage(Buffer.concat([encodeField(3, 2, 'PONG'), encodeField(7, 2, usage)]))),
      ...parser.flush(),
    ];
    expect(evs.filter((e) => e.type === 'usage')).toEqual([
      { type: 'usage', usage: { input: 150, output: 42, cached: 50 } },
    ]);
  });

  it('parses f28 Token Usage dimension groups into usage events (D7)', () => {
    const parser = devinBackend.createBinaryParser!();
    const metric = (key: string, val: number) =>
      Buffer.concat([encodeField(5, 2, key), encodeField(4, 2, encodeField(2, 5, val))]);
    const group = Buffer.concat([
      encodeField(1, 2, 'Token Usage'),
      encodeField(2, 2, metric('input_tokens', 321)),
      encodeField(2, 2, metric('output_tokens', 77)),
      encodeField(2, 2, metric('cached_input_tokens', 11)),
    ]);
    const evs = [...parser.push(frameMessage(encodeField(28, 2, group))), ...parser.flush()];
    expect(evs.filter((e) => e.type === 'usage')).toEqual([
      { type: 'usage', usage: { input: 321, output: 77, cached: 11 } },
    ]);
    // A non-usage group yields nothing.
    const other = parser.push(frameMessage(encodeField(28, 2, encodeField(1, 2, 'Latency'))));
    expect(other.filter((e) => e.type === 'usage')).toHaveLength(0);
  });

  it('captures response signature f10/f21 and replays it on prompts f11/f12/f18 (D8)', () => {
    const parser = devinBackend.createBinaryParser!();
    const sig = new TextEncoder().encode('sealed-signature-bytes');
    const payload = Buffer.concat([
      encodeField(9, 2, 'reasoning'),
      encodeField(10, 2, sig),
      encodeField(21, 2, 'sealed.v1'),
      encodeField(3, 2, 'answer'),
    ]);
    const evs = [...parser.push(frameMessage(payload)), ...parser.flush()];
    const sigEv = evs.find((e) => e.type === 'thinking_delta' && e.signature) as any;
    expect(sigEv.signature.startsWith('dv1.')).toBe(true);
    const decoded = decodeDevinSignature(sigEv.signature)!;
    expect(decoded.signatureType).toBe('sealed.v1');
    expect(Buffer.from(decoded.signature).toString()).toBe('sealed-signature-bytes');

    // Replay: a continuing conversation carrying the signature round-trips it.
    const msgs = devinMessagesFromCommon({
      model: 'm',
      stream: true,
      messages: [
        { role: 'user', content: 'sig-test seed' },
        {
          role: 'assistant',
          content: 'answer',
          parts: [
            { type: 'thinking', text: 'reasoning', signature: sigEv.signature },
            { type: 'text', text: 'answer' },
          ],
        },
        { role: 'user', content: 'continue' },
      ],
    });
    expect(msgs[1].thinking).toBe('reasoning');
    const bytes = encodeDevinChatRequest(
      { model: 'swe-2', stream: true, messages: [
        { role: 'user', content: 'sig-test seed' },
        {
          role: 'assistant', content: 'answer',
          parts: [
            { type: 'thinking', text: 'reasoning', signature: sigEv.signature },
            { type: 'text', text: 'answer' },
          ],
        },
        { role: 'user', content: 'continue' },
      ] },
      'k', 'swe-2-medium',
    );
    const promptMsgs = decodeFields(bytes).filter((f) => f.field === 3 && f.wire === 2);
    const assistant = promptMsgs[1].value as Uint8Array;
    expect(fieldString(assistant, 11)).toBe('reasoning');
    expect(Buffer.from(fieldBytes(assistant, 12)[0]).toString()).toBe('sealed-signature-bytes');
    expect(fieldString(assistant, 18)).toBe('sealed.v1');
  });

  it('encodes prompt images as f10 {1 base64, 2 mime} on the message (D10)', () => {
    const bytes = encodeDevinChatRequest(
      {
        model: 'swe-2', stream: true,
        messages: [{
          role: 'user', content: 'what is this',
          parts: [
            { type: 'text', text: 'what is this' },
            { type: 'image', mime: 'image/png', data: 'aGVsbG8=' },
          ],
        }],
      },
      'k', 'swe-2-medium',
    );
    const msg = decodeFields(bytes).find((f) => f.field === 3 && f.wire === 2)!.value as Uint8Array;
    expect(fieldString(msg, 3)).toBe('what is this');
    const img = fieldBytes(msg, 10)[0];
    expect(fieldString(img, 1)).toBe('aGVsbG8=');
    expect(fieldString(img, 2)).toBe('image/png');
  });

  it('strips tool descriptions into the system preamble on sanitized retry (D4)', () => {
    const built = devinBackend.buildRequest({
      model: 'swe-2', system: 'be brief', stream: true,
      messages: [{ role: 'user', content: 'sanitize-retry seed' }],
      tools: [
        { name: 'read_file', description: 'Read a file', parameters: { type: 'object' } },
        { name: 'exec_command', description: 'Runs a command in a PTY, badly', parameters: { type: 'object' } },
      ],
    }, TOML);
    const retry = sanitizeDevinToolsForRetry(built.body as Uint8Array)!;
    expect(retry[0]).toBe(0x00);
    const proto = retry.slice(5);
    for (const t of decodeFields(proto).filter((f) => f.field === 10 && f.wire === 2)) {
      const inner = t.value as Uint8Array;
      expect(fieldString(inner, 2)).toBeUndefined(); // description stripped
      expect(fieldString(inner, 1)).toBeTruthy();    // name kept
      expect(fieldString(inner, 3)).toBeTruthy();    // parameters kept
    }
    const sys = topStrings(proto, 2)[0];
    expect(sys).toContain('be brief');
    expect(sys).toContain('read_file: Read a file');
    // No tools → nothing to sanitize.
    const noTools = devinBackend.buildRequest(devinReq, TOML);
    expect(sanitizeDevinToolsForRetry(noTools.body as Uint8Array)).toBeUndefined();
  });

  it('executeRequest retries once with sanitized tools on a screen-rejection trailer (D4)', async () => {
    const calls: Uint8Array[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url: any, init: any) => {
      calls.push(new Uint8Array(init.body));
      if (calls.length === 1) {
        return streamResponse(trailerFrame('permission_denied', 'Unable to process request due to an MCP configuration issue.'));
      }
      return streamResponse(new Uint8Array(Buffer.concat([
        frameMessage(encodeField(3, 2, 'PONG')),
        cleanTrailerFrame(),
      ])));
    });
    try {
      const built = devinBackend.buildRequest({
        model: 'swe-2', system: 'sys', stream: true,
        messages: [{ role: 'user', content: 'exec-retry seed' }],
        tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
      }, TOML);
      const res = await devinBackend.executeRequest!({ url: built.url, headers: built.headers, body: built.body });
      expect(calls).toHaveLength(2);
      const retryProto = calls[1].slice(5);
      const tools = decodeFields(retryProto).filter((f) => f.field === 10 && f.wire === 2);
      expect(tools).toHaveLength(1);
      expect(fieldString(tools[0].value as Uint8Array, 2)).toBeUndefined();
      expect(topStrings(retryProto, 2)[0]).toContain('read_file: Read a file');
      // The retried response streams through untouched.
      const body = new Uint8Array(await res.arrayBuffer());
      const parser = devinBackend.createBinaryParser!();
      const evs = [...parser.push(body), ...parser.flush()];
      expect(evs).toContainEqual({ type: 'text', text: 'PONG' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('executeRequest passes a normal stream through without retrying (D4)', async () => {
    const calls: Uint8Array[] = [];
    const payload = Buffer.concat([frameMessage(encodeField(3, 2, 'PONG'))]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url: any, init: any) => {
      calls.push(new Uint8Array(init.body));
      return streamResponse(payload);
    });
    try {
      const built = devinBackend.buildRequest(devinReq, TOML);
      const res = await devinBackend.executeRequest!({ url: built.url, headers: built.headers, body: built.body });
      expect(calls).toHaveLength(1);
      const body = new Uint8Array(await res.arrayBuffer());
      expect(Buffer.from(body).equals(payload)).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
