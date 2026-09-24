// Optional inbound API keys (gateway.json apiKeys). Empty list = no auth, the
// pre-existing localhost-trust behavior. Accepted carriers match CLIProxyAPI
// (internal/access/config_access/provider.go): Authorization (Bearer or raw),
// x-goog-api-key, x-api-key, ?key=, ?auth_token=.
import type http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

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

export type AuthResult = { ok: true } | { ok: false; message: 'Missing API key' | 'Invalid API key' };

export function checkInboundAuth(req: Pick<http.IncomingMessage, 'headers' | 'url'>, keys: readonly string[]): AuthResult {
  if (!keys.length || isInternalRequest(req)) return { ok: true };
  const key = presentedKey(req);
  if (!key) return { ok: false, message: 'Missing API key' };
  return keys.some((k) => safeEqual(k, key)) ? { ok: true } : { ok: false, message: 'Invalid API key' };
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
