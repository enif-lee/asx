// Provider-wide account cooldowns (pool routing). Claude keeps its unified-header
// parser in claude-ratelimit.ts; this module reads every other provider's quota
// signal and exposes one `accountCooledUntil` for the selector.
//
//   codex   429 body {error:{type:"usage_limit_reached", resets_at | resets_in_seconds}}
//   agy     RESOURCE_EXHAUSTED: RetryInfo.retryDelay, ErrorInfo.metadata.quotaResetDelay,
//           or "... after Ns" in the message
//   others  Retry-After, else exponential backoff 1s → 30m per consecutive 429
//   5xx/408 short transient cooldown (gateway.json cooldown.transientSeconds)
//
// Reference: CLIProxyAPI sdk/cliproxy/auth/conductor_cooldown.go MarkResult,
// codex_executor_terminal.go parseCodexRetryAfter, helps/json_retry_helpers.go.
import { dlog } from '../utils/log.js';
import { claudeAccountCooledUntil, noteClaudeRateLimit, type HeaderSource } from './claude-ratelimit.js';
import { getGatewayConfig } from './gateway-config.js';
import { wireFamilyForProvider } from '../proxy/wire-family.js';

const cooldowns = new Map<string, number>();
const backoffStep = new Map<string, number>();

const MIN_QUOTA_COOLDOWN_MS = 10_000;
const MAX_BACKOFF_MS = 30 * 60_000;

function hget(headers: HeaderSource, name: string): string {
  if (!headers) return '';
  const h: any = headers;
  const v = typeof h.get === 'function' ? h.get(name) : h[name];
  if (Array.isArray(v)) return String(v[0] ?? '');
  return v == null ? '' : String(v);
}

function durationMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw * 1000;
  if (typeof raw !== 'string') return undefined;
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = (m[2] || 's').toLowerCase();
  return unit === 'ms' ? n : unit === 'm' ? n * 60_000 : unit === 'h' ? n * 3_600_000 : n * 1000;
}

/** Codex usage_limit_reached reset, as epoch ms. */
export function codexResetMs(body: string, now = Date.now()): number | undefined {
  try {
    const err = JSON.parse(body)?.error;
    if (!err) return undefined;
    if (typeof err.resets_at === 'number' && err.resets_at > 0) return err.resets_at * 1000;
    if (typeof err.resets_in_seconds === 'number' && err.resets_in_seconds > 0) return now + err.resets_in_seconds * 1000;
  } catch {}
  return undefined;
}

/** Gemini / Code Assist RESOURCE_EXHAUSTED retry delay, as epoch ms. */
export function geminiResetMs(body: string, now = Date.now()): number | undefined {
  let j: any;
  try { j = JSON.parse(body); } catch { j = undefined; }
  const err = Array.isArray(j) ? j[0]?.error : j?.error;
  for (const d of err?.details || []) {
    const t = String(d?.['@type'] || '');
    if (t.endsWith('RetryInfo')) {
      const ms = durationMs(d.retryDelay);
      if (ms) return now + ms;
    }
    if (t.endsWith('ErrorInfo')) {
      const ms = durationMs(d.metadata?.quotaResetDelay);
      if (ms) return now + ms;
    }
  }
  const msg = String(err?.message || body || '');
  const m = msg.match(/after (\d+(?:\.\d+)?)s/i);
  if (m) return now + Number(m[1]) * 1000;
  return undefined;
}

function retryAfterMs(headers: HeaderSource, now: number): number | undefined {
  const raw = hget(headers, 'retry-after').trim();
  if (!raw) return undefined;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec > 0) return now + sec * 1000;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? undefined : t;
}

function setCooldown(account: string, until: number, why: string): number {
  const prev = cooldowns.get(account) ?? 0;
  if (until > prev) cooldowns.set(account, until);
  dlog(`[asx-gateway] account ${account} cooled until ${new Date(until).toISOString()} (${why})`);
  return until;
}

/**
 * Record an upstream result for pool routing. Success clears the backoff streak;
 * quota errors and transient failures cool the account. Returns the cooled-until ts.
 */
export function noteUpstreamResult(
  account: string,
  provider: string,
  status: number,
  headers?: HeaderSource,
  body = '',
  now = Date.now(),
): number {
  const cfg = getGatewayConfig().cooldown;
  if (status >= 200 && status < 400) {
    backoffStep.delete(account);
    return 0;
  }
  if (cfg.disabled) return 0;
  const p = provider.toLowerCase();
  if (wireFamilyForProvider(p) === 'messages') {
    // Claude's unified windows keep their own registry (claude-ratelimit.ts).
    return noteClaudeRateLimit(account, status, headers);
  }
  const quota = status === 429 || /RESOURCE_EXHAUSTED|usage_limit_reached/.test(body);
  if (quota) {
    let reset = p === 'codex' ? codexResetMs(body, now)
      : p === 'agy' || p === 'gemini' ? geminiResetMs(body, now)
      : undefined;
    reset ??= retryAfterMs(headers, now);
    if (reset == null) {
      const step = (backoffStep.get(account) ?? 0) + 1;
      backoffStep.set(account, step);
      reset = now + Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (step - 1));
    }
    return setCooldown(account, Math.max(reset, now + MIN_QUOTA_COOLDOWN_MS), `HTTP ${status} quota`);
  }
  if ((status === 408 || status >= 500) && cfg.transientSeconds > 0) {
    return setCooldown(account, now + cfg.transientSeconds * 1000, `HTTP ${status} transient`);
  }
  return 0;
}

/** Cooled-until epoch ms across the generic and Claude registries; 0 = routable. */
export function accountCooledUntil(account: string, now = Date.now()): number {
  const until = cooldowns.get(account) ?? 0;
  if (until && until <= now) cooldowns.delete(account);
  const generic = until > now ? until : 0;
  return Math.max(generic, claudeAccountCooledUntil(account, now));
}

export function cooldownSnapshot(now = Date.now()): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of cooldowns) if (v > now) out[k] = v;
  return out;
}

export function clearCooldowns(): void {
  cooldowns.clear();
  backoffStep.clear();
}
