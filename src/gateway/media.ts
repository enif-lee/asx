import type http from 'node:http';
import type { GatewayServerOptions } from './server.js';
import type { GatewayStatsManager } from './stats.js';

export interface MediaContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  urlPath: string;
  rawUrl: string;
  headerProfile?: string;
  opts: GatewayServerOptions;
  stats: GatewayStatsManager;
  getCredential: (account: string, forceRefresh?: boolean) => Promise<{ token: string; provider: string } | null>;
}

export async function tryHandleMedia(_ctx: MediaContext): Promise<boolean> {
  return false;
}
