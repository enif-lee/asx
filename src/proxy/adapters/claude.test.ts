// Claude backend fingerprint + identity coverage (L3/L4/L5 from the
// competitor analysis): billing system block, ephemeral identity cache_control,
// claude-cli UA + x-app + session headers, metadata.user_id synthesis, and the
// thinking/tool_choice guard.
import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  claudeBackend,
  claudeAccountUuid,
  claudeBillingBlockText,
  claudeBillingFingerprint,
  claudeDeviceId,
  claudeMetadataUserId,
  claudeSessionIdForMessages,
  claudeUuidFromSeed,
  stripClaudeThinkingForForcedTools,
  claudeAdaptiveOnly,
  CLAUDE_CLI_VERSION,
} from './claude.js';

const OAUTH_CRED = JSON.stringify({
  claudeAiOauth: { accessToken: 'tok', refreshToken: 'rt', accountUuid: 'acc-uuid-1' },
});

const baseReq = (over: any = {}) => ({
  model: 'claude-opus-4-8',
  messages: [{ role: 'user', content: 'hello there, world' }],
  stream: true,
  ...over,
});

describe('claude billing fingerprint', () => {
  it('matches the real client formula (sha256 salt+chars+version, 3 hex)', () => {
    // chars at rune indices 4,7,20 of 'hello there, world' (len 18) → 'o','h','0'
    const expected = createHash('sha256')
      .update('59cf53e54c78' + 'oh0' + CLAUDE_CLI_VERSION).digest('hex').slice(0, 3);
    expect(claudeBillingFingerprint('hello there, world')).toBe(expected);
  });

  it('pads missing indices with 0 and produces the full block text', () => {
    expect(claudeBillingFingerprint('hi')).toMatch(/^[0-9a-f]{3}$/);
    expect(claudeBillingBlockText([{ role: 'user', content: 'hello there, world' }]))
      .toBe(`x-anthropic-billing-header: cc_version=${CLAUDE_CLI_VERSION}.${claudeBillingFingerprint('hello there, world')}; cc_entrypoint=cli;`);
  });
});

describe('claude identity helpers', () => {
  it('derives a stable 64-hex device id per credential', () => {
    expect(claudeDeviceId(OAUTH_CRED)).toMatch(/^[0-9a-f]{64}$/);
    expect(claudeDeviceId(OAUTH_CRED)).toBe(claudeDeviceId(OAUTH_CRED));
    expect(claudeDeviceId(JSON.stringify({ claudeAiOauth: { accessToken: 'other' } }))).not.toBe(claudeDeviceId(OAUTH_CRED));
    expect(claudeDeviceId('opaque-token')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reads account_uuid from several credential shapes', () => {
    expect(claudeAccountUuid(OAUTH_CRED)).toBe('acc-uuid-1');
    expect(claudeAccountUuid(JSON.stringify({ claudeAiOauth: { account_uuid: 'snake' } }))).toBe('snake');
    expect(claudeAccountUuid(JSON.stringify({ claudeAiOauth: { account: { uuid: 'nested' } } }))).toBe('nested');
    expect(claudeAccountUuid('bare')).toBe('');
  });

  it('synthesizes metadata.user_id as the {device,account,session} JSON string', () => {
    const uid = JSON.parse(claudeMetadataUserId(OAUTH_CRED, 'sess-1'));
    expect(uid).toEqual({
      device_id: claudeDeviceId(OAUTH_CRED),
      account_uuid: 'acc-uuid-1',
      session_id: 'sess-1',
    });
  });

  it('pins the derived session id to the first user message', () => {
    const msgs = [{ role: 'user', content: 'hi' }];
    const a = claudeSessionIdForMessages(msgs);
    const b = claudeSessionIdForMessages([...msgs, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'turn 2' }]);
    const c = claudeSessionIdForMessages([{ role: 'user', content: 'different' }]);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(claudeUuidFromSeed('x')).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('claude backend request fingerprint', () => {
  it('sends billing + identity system head and the real client headers', () => {
    const { headers, body } = claudeBackend.buildRequest(
      baseReq({ system: 'be terse' }),
      OAUTH_CRED,
    );
    const b = JSON.parse(body);
    expect(b.system[0].text).toBe(claudeBillingBlockText(baseReq().messages));
    expect(b.system[1]).toEqual({
      type: 'text',
      text: "You are Claude Code, Anthropic's official CLI for Claude.",
      cache_control: { type: 'ephemeral' },
    });
    expect(b.system[2]).toEqual({ type: 'text', text: 'be terse' });
    expect(headers['User-Agent']).toBe(`claude-cli/${CLAUDE_CLI_VERSION} (external, cli)`);
    expect(headers['x-app']).toBe('cli');
    expect(headers['x-claude-code-session-id']).toMatch(/^[0-9a-f-]{36}$/);
    const uid = JSON.parse(b.metadata.user_id);
    expect(uid.account_uuid).toBe('acc-uuid-1');
    expect(uid.session_id).toBe(headers['x-claude-code-session-id']);
  });
});

describe('thinking/tool_choice guard (L5)', () => {
  const cred = 'tok';
  const tools = [{ name: 'bash', description: 'run', parameters: { type: 'object', properties: {} } }];

  it('strips thinking when tool_choice is any or tool on the COMMON path', () => {
    for (const toolChoice of ['required', 'any', { name: 'bash' }]) {
      const { body } = claudeBackend.buildRequest(
        baseReq({ tools, toolChoice, thinking: 'enabled', sourceFamily: 'messages' }),
        cred,
      );
      const b = JSON.parse(body);
      expect(['any', 'tool']).toContain(b.tool_choice.type);
      expect(b.thinking).toBeUndefined();
    }
  });

  it('keeps thinking when tool_choice is auto', () => {
    const { body } = claudeBackend.buildRequest(
      baseReq({ tools, toolChoice: 'auto', thinking: 'enabled', sourceFamily: 'messages' }),
      cred,
    );
    expect(JSON.parse(body).thinking).toEqual({ type: 'enabled', budget_tokens: 10000 });
  });

  it('stripClaudeThinkingForForcedTools removes thinking + output_config.effort', () => {
    const body = {
      thinking: { type: 'enabled' },
      output_config: { effort: 'high', other: 1 },
      tool_choice: { type: 'any' },
    };
    const next = stripClaudeThinkingForForcedTools(body);
    expect(next.thinking).toBeUndefined();
    expect(next.output_config).toEqual({ other: 1 });
    expect(body.thinking).toBeDefined(); // input untouched
    const named = stripClaudeThinkingForForcedTools({ ...body, tool_choice: { type: 'tool', name: 'x' } });
    expect(named.thinking).toBeUndefined();
    const auto = stripClaudeThinkingForForcedTools({ ...body, tool_choice: { type: 'auto' } });
    expect(auto.thinking).toBeDefined();
  });
});

describe('adaptive-only models (Opus 5.x / Fable)', () => {
  const cred = 'tok';
  const build = (over: any) => JSON.parse(claudeBackend.buildRequest(baseReq(over), cred).body);

  it('classifies model generations', () => {
    for (const m of ['claude-opus-5-5', 'claude-opus-5.5', 'claude-opus-5', 'claude-sonnet-5', 'claude-fable-5-1', 'claude-5-fable']) {
      expect(claudeAdaptiveOnly(m)).toBe(true);
    }
    for (const m of ['claude-opus-4-8', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001']) {
      expect(claudeAdaptiveOnly(m)).toBe(false);
    }
  });

  it('never sends thinking.disabled cross-wire and forwards effort', () => {
    const b = build({ model: 'claude-opus-5-5', reasoningEffort: 'medium', sourceFamily: 'responses' });
    expect(b.thinking).toBeUndefined();
    expect(b.output_config).toEqual({ effort: 'medium' });
  });

  it('maps same-family enabled/auto to adaptive, never budget_tokens', () => {
    for (const thinking of ['enabled', 'auto']) {
      const b = build({ model: 'claude-opus-5-5', thinking, sourceFamily: 'messages' });
      expect(b.thinking).toEqual({ type: 'adaptive' });
    }
    expect(build({ model: 'claude-opus-5-5', thinking: 'disabled', sourceFamily: 'messages' }).thinking).toBeUndefined();
  });

  it('normalizes codex efforts and drops output_config on forced tool use', () => {
    expect(build({ model: 'claude-opus-5-5', reasoningEffort: 'minimal' }).output_config).toEqual({ effort: 'low' });
    const tools = [{ name: 'bash', parameters: { type: 'object', properties: {} } }];
    const b = build({ model: 'claude-opus-5-5', reasoningEffort: 'high', tools, toolChoice: 'required' });
    expect(b.output_config).toBeUndefined();
  });

  it('keeps pre-5 behavior: cross-wire disabled, effort only on Opus 4.5+', () => {
    const opus48 = build({ model: 'claude-opus-4-8', reasoningEffort: 'high', sourceFamily: 'responses' });
    expect(opus48.thinking).toEqual({ type: 'disabled' });
    expect(opus48.output_config).toEqual({ effort: 'high' });
    expect(build({ model: 'claude-sonnet-4-6', reasoningEffort: 'high' }).output_config).toBeUndefined();
  });
});
