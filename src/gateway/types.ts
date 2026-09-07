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

export interface AccountUsageStats {
  accountName: string;
  provider: string;
  requestCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  lastUsedAt: string;
}

export interface VirtualModelInfo {
  id: string;             // e.g. "work--gpt-4o"
  accountName: string;
  provider: string;
  realModel: string;
  displayName: string;
}
