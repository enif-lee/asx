// Anthropic unified rate-limit bookkeeping for claude-family accounts (L2).
//
// Upstream responses declare which shared windows rejected the request and when
// they reset:
//   anthropic-ratelimit-unified-status            allowed|allowed_warning|rejected
//   anthropic-ratelimit-unified-{5h,7d,7d_oi}-status / -reset  (unix s or RFC3339)
//   retry-after                                  (seconds or HTTP date)
//
// A rejection cools the account until the latest applicable reset (+ fuzz);
// resolveTarget then hands traffic to the next enabled claude account instead of
// retrying a credential the API just refused.
// Reference: CLIProxyAPI internal/runtime/executor/helps/claude_ratelimit.go.
import { dlog } from '../utils/log.js';

export type HeaderSource = { get(name: string): string | null } | Record<string, unknown> | undefined | null;

function hget(headers: HeaderSource, name: string): string {
  if (!headers) return '';
  const h: any = headers;
  const v = typeof h.get === 'function' ? h.get(name) : h[name];
  if (Array.isArray(v)) return String(v[0] ?? '');
  return v == null ? '' : String(v);
}

const statusOf = (headers: HeaderSource, name: string) => hget(headers, name).trim().toLowerCase();
const isAllowed = (status: string) => status === 'allowed' || status === 'allowed_warning';
const isFableOnlyRejection = (s5h: string, s7d: string, sOi: string) =>
  isAllowed(s5h) && isAllowed(s7d) && sOi === 'rejected';

/** unix seconds (float ok) or an HTTP/RFC3339 date → epoch ms; NaN when unparseable. */
function parseResetMs(raw: string): number {
  const s = raw.trim();
  if (!s) return NaN;
  const sec = Number(s);
  if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
  const t = Date.parse(s);
  return Number.isNaN(t) ? NaN : t;
}

/** Retry-After: relative seconds or an absolute date → epoch ms; NaN when unparseable. */
function parseRetryAfterMs(raw: string, now: number): number {
  const s = raw.trim();
  if (!s) return NaN;
  const sec = Number(s);
  if (Number.isFinite(sec) && sec > 0) return now + Math.round(sec * 1000);
  const t = Date.parse(s);
  return Number.isNaN(t) ? NaN : t;
}

/**
 * True when the unified headers reject a shared (account-wide) window. A Fable-only
 * 7d_oi rejection with 5h + 7d still allowed is model-scoped — it does not cool
 * the account for other models.
 */
export function claudeHeadersReject(headers: HeaderSource): boolean {
  const unified = statusOf(headers, 'anthropic-ratelimit-unified-status');
  const s5h = statusOf(headers, 'anthropic-ratelimit-unified-5h-status');
  const s7d = statusOf(headers, 'anthropic-ratelimit-unified-7d-status');
  const sOi = statusOf(headers, 'anthropic-ratelimit-unified-7d_oi-status');
  if (s5h === 'rejected' || s7d === 'rejected') return true;
  if (unified !== 'rejected') return false;
  return !isFableOnlyRejection(s5h, s7d, sOi);
}

/**
 * Latest applicable reset across rejected windows plus Retry-After, as epoch ms.
 * Undefined when no rejected window carried a usable future reset.
 */
export function claudeRateLimitResetMs(headers: HeaderSource, now = Date.now()): number | undefined {
  if (!headers) return undefined;
  const unified = statusOf(headers, 'anthropic-ratelimit-unified-status');
  const s5h = statusOf(headers, 'anthropic-ratelimit-unified-5h-status');
  const s7d = statusOf(headers, 'anthropic-ratelimit-unified-7d-status');
  const sOi = statusOf(headers, 'anthropic-ratelimit-unified-7d_oi-status');
  const fableOnly = isFableOnlyRejection(s5h, s7d, sOi);

  const candidates: number[] = [];
  const push = (ms: number) => { if (Number.isFinite(ms) && ms > now) candidates.push(ms); };

  // Retry-After applies whenever present on a rejection response.
  push(parseRetryAfterMs(hget(headers, 'retry-after'), now));
  if (s5h === 'rejected') push(parseResetMs(hget(headers, 'anthropic-ratelimit-unified-5h-reset')));
  if (s7d === 'rejected') push(parseResetMs(hget(headers, 'anthropic-ratelimit-unified-7d-reset')));
  if (sOi === 'rejected' && !fableOnly) push(parseResetMs(hget(headers, 'anthropic-ratelimit-unified-7d_oi-reset')));
  // The blanket reset applies when any shared window rejected, or when the
  // response carried no window statuses at all (e.g. a bare 429 + reset).
  const unifiedRejected = !fableOnly && (
    unified === 'rejected' || s5h === 'rejected' || s7d === 'rejected' || sOi === 'rejected'
    || (unified === '' && !isAllowed(s5h) && !isAllowed(s7d))
  );
  if (unifiedRejected) push(parseResetMs(hget(headers, 'anthropic-ratelimit-unified-reset')));

  return candidates.length ? Math.max(...candidates) : undefined;
}

// --- Per-account cooldown registry ------------------------------------------
// In-memory on purpose: cooldowns are short-lived routing hints, not durable state.
const cooldowns = new Map<string, number>();

const DEFAULT_COOLDOWN_MS = 60_000; // 429 with no usable reset info
const FUZZ_MS = 30_000;             // 1–30s grace after the reset edge

/** Cooled-until epoch ms for an account; 0 when the account is routable. */
export function claudeAccountCooledUntil(accountName: string, now = Date.now()): number {
  const until = cooldowns.get(accountName) ?? 0;
  if (until <= now) {
    if (until) cooldowns.delete(accountName);
    return 0;
  }
  return until;
}

/**
 * Record a rate-limit rejection for an account. Cools until the latest parsed
 * reset + fuzz; a bare 429 with no reset info gets a short default cooldown.
 * Non-rejecting responses are ignored. Returns the cooled-until ts (0 = none).
 */
export function noteClaudeRateLimit(accountName: string, status: number, headers: HeaderSource, now = Date.now()): number {
  const resetMs = claudeRateLimitResetMs(headers, now);
  if (status !== 429 && resetMs == null && !claudeHeadersReject(headers)) return 0;
  const until = (resetMs ?? now + DEFAULT_COOLDOWN_MS) + 1_000 + Math.floor(Math.random() * FUZZ_MS);
  cooldowns.set(accountName, until);
  dlog(`[asx-gateway] claude account ${accountName} rate-limited (HTTP ${status}) — cooled until ${new Date(until).toISOString()}`);
  return until;
}

/** Test hook: drop all cooldowns. */
export function clearClaudeCooldowns(): void {
  cooldowns.clear();
}
