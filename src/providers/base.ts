export interface ProviderAdapter {
  name: string; // 'claude' | 'codex' | ...

  // Optional usage info string for terminal
  getUsage?(accountName?: string): Promise<string>;

  // Structured quotas for the dashboard (preferred over parsing getUsage text
  // when available): one entry per quota window, real windowStart enables
  // correct pace/elapsed shading. Empty array when unknowable (gateway falls
  // back to text parsing only when this method is absent).
  getQuotas?(accountName: string): Promise<Array<{
    label?: string;
    used: number;
    limit: number;
    resetsAt?: string;
    windowStart?: string;
  }>>;

  // Return the native login command (argv) for this provider, or null if not supported.
  // e.g. claude returns ['claude', 'auth', 'login'] — executed inside the vault container.
  getLoginCommand?(): string[] | null;

  // True if the stored credential is expired (or within the refresh skew of expiring).
  isExpired?(accountName: string): Promise<boolean>;

  // Refresh (rotate) the stored credential for the account. Returns status + message.
  // needsRelogin = the refresh token is revoked/absent; caller may fall back to login flow.
  refresh?(accountName: string): Promise<{ ok: boolean; message: string; needsRelogin?: boolean; retryAfter?: string | null }>;

  // Login flow for providers that only have an API key, not a native CLI session.
  // The key is written straight into the vault container (never the host store).
  // `secret` = an API key handed over by the gateway's account API (no prompt).
  login?(accountName: string, label?: string, vaultUser?: string, secret?: string): Promise<void>;
}
