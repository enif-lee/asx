import type { Command } from 'commander';

/** Host coding harnesses launched by `asx [harness]` (LLM traffic goes to the gateway). */
export const HARNESS_IDS = ['claude', 'codex', 'agy', 'grok', 'pi', 'cursor', 'devin'] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export const HARNESS_ALIASES: Record<string, HarnessId> = {
  gemini: 'agy',
  'claude-code': 'claude',
  'cursor-agent': 'cursor',
};

export const REMOVED_COMMANDS = ['exec', 'e', 'proxy', 'sharing', 'refresh', 'load', 'switch', 's', 'dashboard', 'desktop'] as const;

export function isHarnessId(token: string | undefined): token is HarnessId {
  if (!token) return false;
  const k = token.toLowerCase();
  return (HARNESS_IDS as readonly string[]).includes(k) || k in HARNESS_ALIASES;
}

export function resolveHarnessId(token: string): HarnessId | undefined {
  const k = token.toLowerCase();
  if ((HARNESS_IDS as readonly string[]).includes(k)) return k as HarnessId;
  return HARNESS_ALIASES[k];
}

export function listProgramCommandNames(program: Command): string[] {
  const names = new Set<string>();
  for (const cmd of program.commands) {
    names.add(cmd.name());
    for (const a of cmd.aliases()) names.add(a);
  }
  return [...names];
}
