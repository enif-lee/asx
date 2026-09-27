// Which account each harness session is talking to, so its subagents follow it.
// Claude Code and Codex send the parent's session key on subagent requests
// (x-claude-code-session-id / session-id, see sessionAffinityKey) plus a
// subagent header. Only main-session requests that named their account bind.
import type http from 'node:http';

const TTL_MS = 12 * 3600_000;
const MAX_SESSIONS = 10_000;
const bound = new Map<string, { account: string; expires: number }>();

/** Claude Code Task subagent / Codex spawn_agent request. */
export function isSubagentRequest(headers: http.IncomingHttpHeaders): boolean {
  return !!(headers['x-claude-code-agent-id'] || headers['x-openai-subagent']);
}

export function noteSessionAccount(key: string, account: string, now = Date.now()): void {
  if (!bound.has(key) && bound.size >= MAX_SESSIONS) {
    for (const [k, v] of bound) { if (v.expires <= now) bound.delete(k); }
    if (bound.size >= MAX_SESSIONS) bound.delete(bound.keys().next().value as string);
  }
  bound.delete(key); // re-insert so eviction drops the least recently bound
  bound.set(key, { account, expires: now + TTL_MS });
}

export function sessionAccount(key: string, now = Date.now()): string | undefined {
  const b = bound.get(key);
  if (!b) return undefined;
  if (b.expires <= now) { bound.delete(key); return undefined; }
  return b.account;
}

export function resetSessionAccounts(): void {
  bound.clear();
}
