// Optional inbound API keys (gateway.json apiKeys). Empty list = no auth, the
// pre-existing localhost-trust behavior. Accepted carriers match CLIProxyAPI
// (internal/access/config_access/provider.go): Authorization (Bearer or raw),
// x-goog-api-key, x-api-key, ?key=, ?auth_token=.
import type http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Per-process secret for the gateway's own loopback calls (local compaction,
 * websocket HTTP replay). Never leaves the process.
 */
export const INTERNAL_TOKEN = randomBytes(24).toString('hex');
export const INTERNAL_HEADER = 'x-asx-internal';

export function presentedKey(req: Pick<http.IncomingMessage, 'headers' | 'url'>): string | undefined {
  const h = req.headers;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || '';
  const auth = one(h.authorization).trim();
  if (auth) {
    const m = auth.match(/^bearer\s+(.+)$/i);
    return m ? m[1].trim() : auth;
  }
  for (const name of ['x-goog-api-key', 'x-api-key']) {
    const v = one(h[name]).trim();
    if (v) return v;
  }
  try {
    const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
    return q.get('key') || q.get('auth_token') || undefined;
  } catch {
    return undefined;
  }
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function isInternalRequest(req: Pick<http.IncomingMessage, 'headers'>): boolean {
  const v = req.headers[INTERNAL_HEADER];
  return typeof v === 'string' && safeEqual(v, INTERNAL_TOKEN);
}

/** Roles of gateway.json apiKeys. */
export type KeyScope = 'admin' | 'manager';
/**
 * What a caller may do: an API key's role, or `session` for the per-launch
 * token `asx <harness>` gets (inference only).
 */
export type Scope = KeyScope | 'session';
type KeyEntry = string | { key: string; scope: KeyScope; id?: string };

export type AuthResult =
  | { ok: true; scope: Scope; keyId?: string; sessionId?: string }
  | { ok: false; message: 'Missing API key' | 'Invalid API key' };

/** Per-launch session tokens start with this; the rest is random. */
export const SESSION_TOKEN_PREFIX = 'asxs_';

/** Resolves a session token to its session (null: unknown, ended or idle-expired). */
export type SessionVerifier = (token: string) => { sessionId: string; keyId: string } | null;

/** Stable id for a key that has none in gateway.json: never reveals the key. */
export function derivedKeyId(key: string): string {
  return `k_${createHash('sha256').update(key).digest('hex').slice(0, 10)}`;
}

/**
 * No keys configured (localhost trust) and internal calls act as admin; a
 * session token still names its session then, so its requests stay attributable.
 */
export function checkInboundAuth(
  req: Pick<http.IncomingMessage, 'headers' | 'url'>,
  keys: readonly KeyEntry[],
  verifySession?: SessionVerifier,
): AuthResult {
  const key = presentedKey(req);
  const session = key?.startsWith(SESSION_TOKEN_PREFIX) && verifySession ? verifySession(key) : null;
  if (!keys.length || isInternalRequest(req)) {
    return session ? { ok: true, scope: 'admin', keyId: session.keyId, sessionId: session.sessionId } : { ok: true, scope: 'admin' };
  }
  if (!key) return { ok: false, message: 'Missing API key' };
  if (key.startsWith(SESSION_TOKEN_PREFIX)) {
    return session ? { ok: true, scope: 'session', keyId: session.keyId, sessionId: session.sessionId } : { ok: false, message: 'Invalid API key' };
  }
  for (const k of keys) {
    const entry = typeof k === 'string' ? { key: k, scope: 'admin' as const } : k;
    if (safeEqual(entry.key, key)) return { ok: true, scope: entry.scope, keyId: entry.id || derivedKeyId(entry.key) };
  }
  return { ok: false, message: 'Invalid API key' };
}

/**
 * A browser request from another site. Browsers always send Origin on
 * cross-site POST/PUT/DELETE and WebSocket upgrades; the CLI, harnesses and
 * the gateway's own dashboard don't send a foreign one. Keyless loopback trust
 * must not extend to whatever page the user has open.
 */
export function isCrossOrigin(req: Pick<http.IncomingMessage, 'headers'>, trustForwardedHost = false): boolean {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !!origin;
  try {
    const host = new URL(origin).host;
    if (host === String(req.headers.host || '')) return false;
    // A reverse proxy may rewrite Host and forward the public one, but any page
    // can set X-Forwarded-Host too: honour it only when keys guard the gateway.
    const fwd = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    return !(trustForwardedHost && host === fwd);
  } catch {
    return true;
  }
}

const RANK: Record<Scope, number> = { session: 0, manager: 1, admin: 2 };

/**
 * Least scope a path needs. Model APIs (everything outside /api) take a
 * session token; the gateway's own /api needs a manager key (login, accounts,
 * settings, usage, sessions); changing API keys needs admin.
 */
export function requiredScope(method: string | undefined, urlPath: string): Scope {
  if (urlPath.startsWith('/api/admin/keys') && method !== 'GET' && method !== 'HEAD') return 'admin';
  if (urlPath.startsWith('/api/')) return 'manager';
  return 'session';
}

export function scopeAllows(have: Scope, need: Scope): boolean {
  return RANK[have] >= RANK[need];
}

/** Paths that change or reveal gateway state (not the model APIs). */
export function isManagementPath(method: string | undefined, urlPath: string): boolean {
  return requiredScope(method, urlPath) !== 'session';
}

/** Paths that stay open with keys configured: health probes and the SPA shell. */
export function isAuthExemptPath(method: string | undefined, urlPath: string): boolean {
  if (urlPath === '/healthz' || urlPath === '/health') return true;
  if (method !== 'GET' && method !== 'HEAD') return false;
  return urlPath === '/' || urlPath === '/dashboard' || urlPath.startsWith('/dashboard/') || urlPath.startsWith('/assets/');
}

export function authErrorBody(urlPath: string, message: string): any {
  if (urlPath.startsWith('/v1/realtime')) {
    return { error: { message, type: 'authentication_error', param: null, code: 'invalid_api_key' } };
  }
  return { error: message };
}
