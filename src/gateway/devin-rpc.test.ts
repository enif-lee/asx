import { describe, expect, it } from 'vitest';
import { concat, decodeFields, encodeField, fieldString, frameMessage, splitFrames } from '../proxy/adapters/cursor-proto.js';
import { parseDevinChatRequest } from '../proxy/adapters/devin-agent.js';
import {
  encodeChatEventProto,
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

    const ev = encodeChatEventProto({ deltaTokens: 'hi', deltaText: 'hi' });
    expect(fieldString(ev, 3)).toBe('hi');
    const framed = frameMessage(ev);
    const split = splitFrames(framed);
    expect(split.frames).toHaveLength(1);
    const end = frameConnectEnd();
    expect(end[0]).toBe(0x02);
    expect(decodeFields(encodeUserStatusProto()).some((f) => f.field === 1)).toBe(true);
  });
});
