export interface GatewayConfig {
  port: number;
  host: string;
  defaultProfile?: string;
  debug?: boolean;
}

export interface RouteTarget {
  accountName: string;
  provider: string;
  vaultUser: string;
  rawModel: string;
  credential: string;
}

export interface QuotaWindow {
  used: number;
  limit: number;
  resetsAt?: string;
  windowStart?: string;
  label?: string;
}

export interface AccountUsageStats {
  accountName: string;
  provider: string;
  requestCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  lastUsedAt: string;
  /** Real provider quota windows (one bar each). Request/token counters are never a limit. */
  quotas?: QuotaWindow[];
}

export interface VirtualModelInfo {
  id: string;             // presented label, e.g. "ed.codex GPT 5.6 Sol"
  accountName: string;
  provider: string;
  realModel: string;
  displayName: string;
  effort?: string;        // provider-reported default effort
  efforts?: readonly string[]; // effort levels the model actually accepts
  contextWindow?: number; // catalog-provided token window when known
}
