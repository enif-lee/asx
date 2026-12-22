import type { AccountRecord } from '../store/accounts.js';
import type { ResetCoupon } from '../usage-pace.js';
export type { ResetCoupon };

export interface QuotaWindow {
  windowLabel: string;
  usedPct: number;
  resetsAt: string | null;
  windowStart: string | null;
}

export function usageTimeout(signal?: AbortSignal, ms = 15000): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export interface UsageResult {
  ok: boolean;
  windows: QuotaWindow[];
  resets?: ResetCoupon[] | null;
  error?: string;
  httpStatus?: number;
  unauthorized?: boolean;
}

export interface RefreshResult {
  ok: boolean;
  refreshed?: boolean;
  error?: string;
  needsRelogin?: boolean;
  skippedBusy?: boolean;
}

export interface LoginOptions {
  label?: string;
  browser?: boolean;
  email?: string;
  sso?: boolean;
  fromLive?: boolean;
  deviceAuth?: boolean;
  withApiKey?: boolean;
  withAccessToken?: boolean;
  oauth?: boolean;
  forceManualTokenFlow?: boolean;
  claudeai?: boolean;
  console?: boolean;
  longLived?: boolean;
}

export interface ProviderAdapter {
  readonly id: string;
  readonly kind: AccountRecord['kind'];
  readonly binary?: string;
  readonly envHomeKey?: string;

  /** Run interactive login or capture credentials into an isolated profile / snapshot. */
  login(accountName: string, options?: LoginOptions): Promise<AccountRecord>;

  /** Check whether a usable credential currently exists for the account. */
  hasCredential(account: AccountRecord): boolean;

  /** Read-only quota/usage fetch. Never mutates tokens. */
  fetchUsage(account: AccountRecord, signal?: AbortSignal): Promise<UsageResult>;

  /** Refresh OAuth token ONLY when profile is idle (no live CLI PIDs). */
  refreshIfIdle(account: AccountRecord, options?: { force?: boolean; signal?: AbortSignal }): Promise<RefreshResult>;

  /** Clean up profile directory / keychain items when removing an account. */
  cleanup?(account: AccountRecord): void;
}

export function decodeJwtPayload(token: string): Record<string, any> | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    return JSON.parse(Buffer.from(b64 + pad, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

export function computeWindowStart(resetsAtIso: string | null, windowSecs: number): string | null {
  if (!resetsAtIso) return null;
  const endMs = Date.parse(resetsAtIso);
  if (!Number.isFinite(endMs)) return null;
  return new Date(endMs - windowSecs * 1000).toISOString();
}

export const REFRESH_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

const TERMINAL_REFRESH_CODES = new Set([
  'invalid_grant',
  'refresh_token_expired',
  'refresh_token_reused',
  'refresh_token_invalidated',
]);

/** Extract RFC 6749 `error`, OpenAI `error.code`, or top-level `code` from an OAuth error body. */
export function extractOAuthErrorCode(body: string): string | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object') return null;
    const err = parsed.error;
    if (typeof err === 'string' && err) return err;
    if (err && typeof err === 'object' && typeof err.code === 'string' && err.code) return err.code;
    if (typeof parsed.code === 'string' && parsed.code) return parsed.code;
  } catch {
    // non-JSON body (e.g. HTML WAF page)
  }
  return null;
}

/** True only when the provider explicitly rejects the refresh token itself (not transient 5xx/429/WAF). */
export function isTerminalRefreshError(status: number, body: string): boolean {
  if (status !== 400 && status !== 401 && status !== 403) return false;
  const code = extractOAuthErrorCode(body);
  return code != null && TERMINAL_REFRESH_CODES.has(code);
}

/** Decode JWT `exp` claim to Unix milliseconds, or null if absent/invalid. */
export function jwtExpiryMs(token: string | undefined): number | null {
  if (!token) return null;
  const exp = decodeJwtPayload(token)?.exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
}
