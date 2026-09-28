// Per-request facts the request log records without threading them through
// every handler: which inbound key made the call and which endpoint it hit.
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  /** Inbound key id ('' = no key configured / local trust). */
  keyId: string;
  /** Normalized endpoint, e.g. `POST /v1/messages`. */
  endpoint: string;
  /** asx launch session the request's token belongs to ('' = none). */
  sessionId: string;
  /** The caller's role (admin in keyless mode). */
  scope?: 'admin' | 'manager' | 'session';
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

/** Headers the gateway's own loopback replays carry (trusted only with the internal token). */
export const KEY_ID_HEADER = 'x-asx-key-id';
export const ENDPOINT_HEADER = 'x-asx-endpoint';
export const SESSION_ID_HEADER = 'x-asx-session-id';

export function currentRequestContext(): RequestContext | undefined {
  return requestContext.getStore();
}

/** Headers that attribute a loopback replay to the request that caused it. */
export function contextHeaders(): Record<string, string> {
  const ctx = currentRequestContext();
  if (!ctx) return {};
  return { [KEY_ID_HEADER]: ctx.keyId, [ENDPOINT_HEADER]: ctx.endpoint, [SESSION_ID_HEADER]: ctx.sessionId };
}

/** `POST /v1beta/models/*:generateContent`: model ids and resource ids collapse to `*`. */
export function normalizeEndpoint(method: string | undefined, urlPath: string): string {
  const p = urlPath
    .replace(/\/models\/[^/:]+(?=[:/]|$)/, '/models/*')
    .replace(/\/(videos|files|responses|realtime\/calls)\/[^/]+/, '/$1/*');
  return `${(method || 'GET').toUpperCase()} ${p}`;
}
