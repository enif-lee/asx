// Account choice for a bare / aliased model that several accounts serve.
// Explicit account requests (virtual id, account syntax, profile header) never
// come here. Strategies (gateway.json routing.strategy):
//
//   priority     route-priority order; the first routable account (default)
//   fill-first   same as priority — stay on the top account until it cools
//   round-robin  rotate within the top-priority provider group
//   weighted     smooth weighted round-robin (routing.weights) within that group
//
// Optional session affinity keeps one conversation on one account so the
// upstream prompt cache survives. Reference: CLIProxyAPI sdk/cliproxy/auth/selector.go.
import type http from 'node:http';
import type { VirtualModelInfo } from './types.js';
import type { GatewayConfig } from './gateway-config.js';
import { accountCooledUntil } from './cooldown.js';

const rrCursor = new Map<string, number>();
const wrrCurrent = new Map<string, Map<string, number>>();
const affinity = new Map<string, { account: string; expires: number }>();
const AFFINITY_MAX = 10_000;

function hdr(headers: http.IncomingHttpHeaders | undefined, name: string): string {
  const v = headers?.[name];
  return (Array.isArray(v) ? v[0] : v) || '';
}

/**
 * Conversation key, CLIProxyAPI order (selector.go ExtractSessionID) minus the
 * derived / message-hash fallbacks.
 */
export function sessionAffinityKey(headers: http.IncomingHttpHeaders | undefined, body: any): string | undefined {
  const h = (n: string) => hdr(headers, n);
  if (h('x-claude-code-session-id')) return `cc:${h('x-claude-code-session-id')}`;
  const uid = body?.metadata?.user_id;
  if (typeof uid === 'string' && uid) return `uid:${uid}`;
  for (const n of ['session-id', 'session_id', 'thread-id']) if (h(n)) return `sid:${h(n)}`;
  const turnMeta = h('x-codex-turn-metadata');
  if (turnMeta) {
    try { const sid = JSON.parse(turnMeta)?.session_id; if (sid) return `sid:${sid}`; } catch {}
  }
  if (h('x-session-id')) return `xsid:${h('x-session-id')}`;
  if (h('x-session-affinity')) return `aff:${h('x-session-affinity')}`;
  if (h('x-client-request-id')) return `crid:${h('x-client-request-id')}`;
  if (typeof body?.session_id === 'string' && body.session_id) return `bsid:${body.session_id}`;
  if (typeof body?.prompt_cache_key === 'string' && body.prompt_cache_key) return `pck:${body.prompt_cache_key}`;
  if (typeof body?.conversation?.id === 'string') return `conv:${body.conversation.id}`;
  if (typeof body?.conversation_id === 'string' && body.conversation_id) return `conv:${body.conversation_id}`;
  return undefined;
}

function dedupeByAccount(candidates: VirtualModelInfo[]): VirtualModelInfo[] {
  const seen = new Set<string>();
  return candidates.filter((c) => (seen.has(c.accountName) ? false : (seen.add(c.accountName), true)));
}

function pickWeighted(group: VirtualModelInfo[], key: string, weights: Record<string, number>): VirtualModelInfo {
  const state = wrrCurrent.get(key) ?? new Map<string, number>();
  wrrCurrent.set(key, state);
  let total = 0;
  let best: VirtualModelInfo | undefined;
  let bestScore = -Infinity;
  for (const c of group) {
    const w = weights[c.accountName] ?? 1;
    if (w <= 0) continue;
    total += w;
    const cur = (state.get(c.accountName) ?? 0) + w;
    state.set(c.accountName, cur);
    if (cur > bestScore) { bestScore = cur; best = c; }
  }
  if (!best) return group[0];
  state.set(best.accountName, (state.get(best.accountName) ?? 0) - total);
  return best;
}

export interface SelectOptions {
  cfg: GatewayConfig;
  /** Stable key for round-robin state (the requested model). */
  key: string;
  affinityKey?: string;
  now?: number;
}

/**
 * Order candidate accounts for one request: the chosen account first, then the
 * remaining routable ones (retry order), cooled accounts last.
 */
export function orderCandidates(candidates: VirtualModelInfo[], opts: SelectOptions): VirtualModelInfo[] {
  const now = opts.now ?? Date.now();
  const list = dedupeByAccount(candidates);
  if (list.length < 2) return list;
  const routable = list.filter((c) => !accountCooledUntil(c.accountName, now));
  const cooled = list.filter((c) => accountCooledUntil(c.accountName, now));
  if (!routable.length) {
    // Everyone is cooling: soonest reset first.
    return [...cooled].sort((a, b) => accountCooledUntil(a.accountName, now) - accountCooledUntil(b.accountName, now));
  }
  const { strategy, sessionAffinity, weights } = opts.cfg.routing;

  if (sessionAffinity.enabled && opts.affinityKey) {
    const bound = affinity.get(opts.affinityKey);
    if (bound && bound.expires > now) {
      const hit = routable.find((c) => c.accountName === bound.account);
      if (hit) {
        bound.expires = now + sessionAffinity.ttlSeconds * 1000;
        return [hit, ...routable.filter((c) => c !== hit), ...cooled];
      }
    }
  }

  let chosen = routable[0];
  if (strategy === 'round-robin' || strategy === 'weighted') {
    // Rotate only inside the top-priority provider group.
    const group = routable.filter((c) => c.provider === routable[0].provider);
    if (group.length > 1) {
      if (strategy === 'weighted') chosen = pickWeighted(group, opts.key, weights);
      else {
        const i = rrCursor.get(opts.key) ?? 0;
        rrCursor.set(opts.key, i + 1);
        chosen = group[i % group.length];
      }
    }
  }

  if (sessionAffinity.enabled && opts.affinityKey) bindAffinity(opts.affinityKey, chosen.accountName, sessionAffinity.ttlSeconds, now);
  return [chosen, ...routable.filter((c) => c !== chosen), ...cooled];
}

/** Re-bind a conversation after a failover picked a different account. */
export function bindAffinity(key: string, account: string, ttlSeconds: number, now = Date.now()): void {
  if (affinity.size >= AFFINITY_MAX) {
    for (const [k, v] of affinity) { if (v.expires <= now) affinity.delete(k); }
    if (affinity.size >= AFFINITY_MAX) affinity.delete(affinity.keys().next().value as string);
  }
  affinity.set(key, { account, expires: now + ttlSeconds * 1000 });
}

export function resetSelectorState(): void {
  rrCursor.clear();
  wrrCurrent.clear();
  affinity.clear();
}
