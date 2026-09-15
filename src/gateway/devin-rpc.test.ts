import { describe, expect, it } from 'vitest';
import { concat, decodeFields, encodeField, fieldString, fieldVarint, frameMessage, splitFrames } from '../proxy/adapters/cursor-proto.js';
import { parseDevinChatRequest } from '../proxy/adapters/devin-agent.js';
import {
  encodeChatEventProto,
  encodeModelConfigsProto,
  encodeTeamSettingsProto,
  encodeUserStatusProto,
  frameConnectEnd,
  isDevinRpcPath,
  parseDevinRequestBody,
  protoChatToJson,
  syntheticTeamSettings,
  syntheticUserStatus,
} from './devin-rpc.js';

describe('devin Connect-RPC surface', () => {
  it('matches /exa. RPC paths', () => {
    expect(isDevinRpcPath('/exa.api_server_pb.ApiServerService/GetChatMessage')).toBe(true);
    expect(isDevinRpcPath('/exa.seat_management_pb.SeatManagementService/GetUserStatus')).toBe(true);
    expect(isDevinRpcPath('/v1/messages')).toBe(false);
  });

  it('builds a permissive GetUserStatus JSON body with canUseCli', () => {
    const us = syntheticUserStatus().userStatus as any;
    expect(us.canUseCli).toBe(true);
    expect(us.email).toBe('asx@local');
    expect(us.planStatus.planInfo.planName).toBe('ASX Gateway');
  });

  it('omits cli_allowed_version_constraint from team settings', () => {
    const team = syntheticTeamSettings(['acct.codex GPT 5.6 Sol']);
    expect(team.allowedModelUids).toEqual(['acct.codex GPT 5.6 Sol']);
    expect(team.defaultModelUid).toBe('acct.codex GPT 5.6 Sol');
    expect(team).not.toHaveProperty('cliAllowedVersionConstraint');
    expect(team).not.toHaveProperty('cli_allowed_version_constraint');
  });

  it('encodes UserStatus.team_status as a varint, not a string', () => {
    const buf = encodeUserStatusProto();
    const user = decodeFields(buf)[0]?.value as Uint8Array;
    expect(fieldVarint(user, 4)).toBe(1);
    expect(fieldString(user, 5)).toBe('asx@local');
  });

  it('encodes ClientModelConfig label + model_uid slug', () => {
    const buf = encodeModelConfigsProto(['acct.codex GPT 5.6 Sol']);
    const top = decodeFields(buf);
    expect(top).toHaveLength(1);
    expect(top[0].field).toBe(1);
    const inner = decodeFields(top[0].value as Uint8Array);
    expect(fieldString(top[0].value as Uint8Array, 1)).toBe('acct.codex GPT 5.6 Sol');
    expect(fieldString(top[0].value as Uint8Array, 22)).toBe('acct.codex-gpt-5.6-sol');
    expect(inner.map((f) => f.field)).toEqual([1, 22]);
  });

  it('encodes team-settings allowed_model_uids as Devin slugs', () => {
    const buf = encodeTeamSettingsProto(['acct.codex GPT 5.6 Sol']);
    expect(fieldString(buf, 5)).toBe('acct.codex-gpt-5.6-sol');
    expect(fieldString(buf, 19)).toBeUndefined();
  });

  it('parses Connect-JSON GetChatMessage into COMMON', () => {
    const common = parseDevinChatRequest('/exa.api_server_pb.ApiServerService/GetChatMessage', {
      modelOrAlias: { model: 'personal.codex--gpt-5.6-sol' },
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'read', description: 'r', parameters: { type: 'object' } }],
      completionConfig: { maxTokens: 32, effort: 'high' },
    });
    expect(common.model).toBe('personal.codex--gpt-5.6-sol');
    expect(common.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(common.tools?.[0].name).toBe('read');
    expect(common.maxTokens).toBe(32);
    expect(common.reasoningEffort).toBe('high');
  });

  it('ignores metadata strings like devin-cli when picking the model', () => {
    const meta = concat(
      encodeField(1, 2, 'devin-cli'),
      encodeField(2, 2, '3000.10.21'),
      encodeField(3, 2, 'asx-proxy-dummy'),
    );
    const msg = concat(
      encodeField(1, 2, 'user'),
      encodeField(2, 2, 'hello proto'),
    );
    const alias = concat(encodeField(1, 2, 'p.devin-claude-opus-5'));
    const body = concat(
      encodeField(1, 2, meta),
      encodeField(2, 2, msg),
      encodeField(3, 2, alias),
    );
    const json = protoChatToJson(body);
    expect(json.model).toBe('p.devin-claude-opus-5');
    expect(json.messages).toEqual([{ role: 'user', content: 'hello proto' }]);
  });

  it('parses f10 tool definitions from a proto GetChatMessage', () => {
    const tool = concat(
      encodeField(1, 2, 'read'),
      encodeField(2, 2, 'Read a file'),
      encodeField(3, 2, '{"type":"object","properties":{"path":{"type":"string"}}}'),
    );
    const msg = concat(
      encodeField(1, 2, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
      encodeField(2, 0, 1),
      encodeField(3, 2, 'analyze this project'),
    );
    const inner = concat(
      encodeField(3, 2, msg),
      encodeField(10, 2, tool),
      encodeField(21, 2, 'p.devin-claude-opus-5'),
    );
    const withSystem = concat(
      encodeField(2, 2, 'you are a coding agent with a read tool'),
      inner,
    );
    const json = protoChatToJson(frameMessage(withSystem));
    expect(json.system).toBe('you are a coding agent with a read tool');
    expect(json.tools).toEqual([{
      name: 'read',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    }]);
    const common = parseDevinChatRequest('/exa.api_server_pb.ApiServerService/GetChatMessage', json);
    expect(common.tools?.[0].name).toBe('read');
    expect(common.system).toBe('you are a coding agent with a read tool');
  });

  it('unwraps Connect frames and reads role-enum messages + field 21 model', () => {
    const meta = concat(encodeField(1, 2, 'devin-cli'), encodeField(3, 2, 'asx-proxy-dummy'));
    const msg = concat(
      encodeField(1, 2, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
      encodeField(2, 0, 1),
      encodeField(3, 2, 'hello proto'),
    );
    const inner = concat(
      encodeField(1, 2, meta),
      encodeField(3, 2, msg),
      encodeField(21, 2, 'p.devin-claude-opus-5'),
    );
    const json = protoChatToJson(frameMessage(inner));
    expect(json.model).toBe('p.devin-claude-opus-5');
    expect(json.messages).toEqual([{ role: 'user', content: 'hello proto' }]);
  });

  it('lenient-decodes proto chat requests and frames stream + end', () => {
    const msg = concat(
      encodeField(1, 2, 'user'),
      encodeField(2, 2, 'hello proto'),
    );
    const body = concat(
      encodeField(2, 2, msg),
      encodeField(3, 2, concat(encodeField(1, 2, 'work.claude--opus'))),
    );
    const json = protoChatToJson(body);
    expect(json.messages).toEqual([{ role: 'user', content: 'hello proto' }]);
    expect(json.model).toBe('work.claude--opus');

    const parsed = parseDevinRequestBody(Buffer.from('{"messages":[{"role":"user","content":"x"}]}'), 'application/json');
    expect(parsed.messages[0].content).toBe('x');

    const ev = encodeChatEventProto({ deltaText: 'hi' });
    expect(fieldString(ev, 3)).toBe('hi');
    const toolEv = encodeChatEventProto({
      deltaToolCalls: [{ id: 'functions.read:0', name: 'read', argumentsJson: '{"path":"package.json"}' }],
    });
    const call = decodeFields(toolEv).find((f) => f.field === 6)?.value as Uint8Array;
    expect(fieldString(call, 1)).toBe('functions.read:0');
    expect(fieldString(call, 2)).toBe('read');
    expect(fieldString(call, 3)).toBe('{"file_path":"package.json"}');
    const adapted = encodeChatEventProto({
      deltaToolCalls: [{ id: 'c1', name: 'read', argumentsJson: '{"path":"README.md"}' }],
    });
    const adaptedCall = decodeFields(adapted).find((f) => f.field === 6)?.value as Uint8Array;
    expect(fieldString(adaptedCall, 3)).toBe('{"file_path":"README.md"}');
    const framed = frameMessage(ev);
    const split = splitFrames(framed);
    expect(split.frames).toHaveLength(1);
    const end = frameConnectEnd();
    expect(end[0]).toBe(0x02);
    expect(decodeFields(encodeUserStatusProto()).some((f) => f.field === 1)).toBe(true);
  });
});
