// Per-launch session tokens. `asx <harness>` asks the gateway for one
// (POST /api/sessions, with the CLI's admin/manager key) and injects it into
// the harness instead of an API key: it can call the model APIs only, it names
// the launch so every request is attributable to it (requests.session_id), and
// it dies with the launch (DELETE on exit) or after 7 days unused.
import { createHash, randomBytes } from 'node:crypto';
import { SESSION_TOKEN_PREFIX } from './inbound-auth.js';
import type { SessionRecord } from './request-log.js';
import type { GatewayStatsManager } from './stats.js';

export const SESSION_IDLE_MS = 7 * 86_400_000;
// DB writes for last-use are throttled; the in-memory cache keeps verification cheap.
const TOUCH_EVERY_MS = 60_000;
const CACHE_TTL_MS = 30_000;

export interface SessionMeta {
  harness?: string;
  profile?: string;
  host?: string;
  cwd?: string;
  client?: string;
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const clip = (v: unknown, n = 256) => String(v ?? '').slice(0, n);

export class SessionTokens {
  private cache = new Map<string, { s: SessionRecord; at: number; touched: number }>();

  constructor(private stats: GatewayStatsManager, private now: () => number = Date.now) {}

  /** A new session; the token is returned only here (the DB keeps its hash). */
  issue(meta: SessionMeta, keyId: string): { session: SessionRecord; token: string } {
    const token = `${SESSION_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const t = this.now();
    const session: SessionRecord = {
      id: `s_${randomBytes(8).toString('hex')}`,
      keyId,
      harness: clip(meta.harness, 32),
      profile: clip(meta.profile, 64),
      host: clip(meta.host, 128),
      cwd: clip(meta.cwd, 512),
      client: clip(meta.client, 64),
      createdAt: t,
      lastUsedAt: t,
      endedAt: null,
      endReason: null,
    };
    this.stats.sessions.createSession({ ...session, tokenHash: hashToken(token) });
    return { session, token };
  }

  /** The live session behind a token, or null (unknown, ended, idle-expired). */
  verify(token: string): { sessionId: string; keyId: string } | null {
    const hash = hashToken(token);
    const t = this.now();
    let hit = this.cache.get(hash);
    if (!hit || t - hit.at > CACHE_TTL_MS) {
      const s = this.stats.sessions.sessionByTokenHash(hash);
      if (!s) { this.cache.delete(hash); return null; }
      hit = { s, at: t, touched: hit?.touched ?? s.lastUsedAt };
      this.cache.set(hash, hit);
    }
    const s = hit.s;
    if (s.endedAt != null) return null;
    if (t - Math.max(s.lastUsedAt, hit.touched) > SESSION_IDLE_MS) {
      this.end(s.id, 'idle');
      return null;
    }
    if (t - hit.touched > TOUCH_EVERY_MS) {
      hit.touched = t;
      s.lastUsedAt = t;
      this.stats.sessions.touchSession(s.id, t);
    }
    return { sessionId: s.id, keyId: s.keyId };
  }

  end(id: string, reason: 'exited' | 'revoked' | 'idle'): boolean {
    const ended = this.stats.sessions.endSession(id, reason, this.now());
    for (const [h, v] of this.cache) if (v.s.id === id) this.cache.delete(h);
    return ended;
  }
}
