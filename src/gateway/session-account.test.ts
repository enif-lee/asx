import { describe, it, expect, afterEach } from 'vitest';
import { isSubagentRequest, noteSessionAccount, resetSessionAccounts, sessionAccount } from './session-account.js';
import { parseModelRoute } from './models.js';
import { parseSlotMarker, slotMarker } from '../proxy/claude-slots.js';
import { parseGatewayConfig } from './gateway-config.js';
import type { VirtualModelInfo } from './types.js';

const vm = (accountName: string, provider: string, realModel: string, pretty: string): VirtualModelInfo => ({
  id: `${accountName} ${pretty}`, accountName, provider, realModel, displayName: `${accountName} ${pretty}`,
});

const catalog = [
  vm('work.codex', 'codex', 'gpt-5.5', 'GPT 5.5'),
  vm('work.codex', 'codex', 'gpt-5.5-mini', 'GPT 5.5 Mini'),
  vm('me.claude', 'claude', 'claude-opus-5-5', 'Claude Opus 5.5'),
  vm('me.claude', 'claude', 'claude-sonnet-5', 'Claude Sonnet 5'),
  vm('alt.codex', 'codex', 'gpt-5.5', 'GPT 5.5'),
];
const cfg = parseGatewayConfig({});

afterEach(() => resetSessionAccounts());

describe('session account binding', () => {
  it('detects Claude Code and Codex subagent requests', () => {
    expect(isSubagentRequest({ 'x-claude-code-agent-id': 'a1' })).toBe(true);
    expect(isSubagentRequest({ 'x-openai-subagent': 'collab_spawn' })).toBe(true);
    expect(isSubagentRequest({ 'x-claude-code-session-id': 's' })).toBe(false);
  });

  it('expires a binding after its TTL', () => {
    noteSessionAccount('cc:s', 'work.codex', 0);
    expect(sessionAccount('cc:s', 1000)).toBe('work.codex');
    expect(sessionAccount('cc:s', 13 * 3600_000)).toBeUndefined();
  });

  it('round-trips slot markers', () => {
    expect(parseSlotMarker(slotMarker('HAIKU', 'me.claude Claude Sonnet 5'))).toEqual({ slot: 'HAIKU', fallback: 'me.claude Claude Sonnet 5' });
    expect(parseSlotMarker('me.claude Claude Sonnet 5')).toBeUndefined();
  });
});

describe('parseModelRoute with a session', () => {
  it('routes a bare model to the session account before the launch profile', () => {
    const r = parseModelRoute('gpt-5.5', 'me.claude', catalog, cfg, { account: 'alt.codex', subagent: true });
    expect(r).toMatchObject({ accountName: 'alt.codex', realModel: 'gpt-5.5', pinned: true });
  });

  it('keeps failover for main-session bare models', () => {
    const r = parseModelRoute('gpt-5.5', undefined, catalog, cfg, { account: 'alt.codex', subagent: false });
    expect(r.pinned).toBe(false);
    expect(r.candidates?.map((c) => c.accountName)).toEqual(['work.codex', 'alt.codex']);
  });

  it('skips excluded models when re-picking a slot', () => {
    const excl = parseGatewayConfig({ excludedModels: { 'work.codex': ['gpt-5.5-mini'] } });
    const r = parseModelRoute(slotMarker('HAIKU', 'me.claude Claude Sonnet 5'), undefined, catalog, excl, { account: 'work.codex', subagent: true });
    expect(r).toMatchObject({ accountName: 'work.codex', realModel: 'gpt-5.5', resolved: true });
  });

  it('keeps the requested model when the session account does not serve it', () => {
    const r = parseModelRoute('claude-sonnet-5', undefined, catalog, cfg, { account: 'work.codex', subagent: true });
    expect(r).toMatchObject({ accountName: 'me.claude', realModel: 'claude-sonnet-5' });
  });

  it('moves a subagent slot alias onto the session account', () => {
    const marker = slotMarker('OPUS', 'me.claude Claude Opus 5.5');
    const r = parseModelRoute(marker, undefined, catalog, cfg, { account: 'work.codex', subagent: true });
    expect(r).toMatchObject({ accountName: 'work.codex', realModel: 'gpt-5.5', pinned: true });
    const fast = parseModelRoute(slotMarker('HAIKU', 'me.claude Claude Sonnet 5'), undefined, catalog, cfg, { account: 'work.codex', subagent: true });
    expect(fast).toMatchObject({ accountName: 'work.codex', realModel: 'gpt-5.5-mini' });
  });

  it('keeps the launch-time slot pick outside subagents or without a session', () => {
    const marker = slotMarker('OPUS', 'me.claude Claude Opus 5.5');
    const main = parseModelRoute(marker, undefined, catalog, cfg, { account: 'work.codex', subagent: false });
    expect(main).toMatchObject({ accountName: 'me.claude', realModel: 'claude-opus-5-5' });
    const fresh = parseModelRoute(marker, undefined, catalog, cfg, { subagent: true });
    expect(fresh).toMatchObject({ accountName: 'me.claude', realModel: 'claude-opus-5-5' });
  });
});
