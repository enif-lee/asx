export interface TokenWindow {
  requests: number;
  input: number;
  output: number;
  cached: number;
}

export interface AccountTokens {
  now: number;
  windows: { '5h': Record<string, TokenWindow>; daily: Record<string, TokenWindow>; weekly: Record<string, TokenWindow> };
}

export type WindowTokens = Partial<Record<keyof AccountTokens['windows'], TokenWindow>>;

import type { ResetCoupon } from '../../../src/usage-pace';

export interface UsageRow {
  accountName: string;
  provider: string;
  error: string | null;
  fetchedAt: number | null;
  headline: ReturnType<typeof import('../../../src/usage-pace').representativeWindow>;
  resets: ResetCoupon[] | null;
  windows: Array<{
    label: string;
    usedPct: number;
    elapsedPct: number | null;
    resetLabel: string;
  }>;
}
