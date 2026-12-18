import { upsertAccount, type AccountRecord } from '../store/accounts.js';
import {
  computeWindowStart,
  type ProviderAdapter,
  type QuotaWindow,
  type RefreshResult,
  type UsageResult,
  usageTimeout,
} from './types.js';

export const ZAI_DEFAULT_ANTHROPIC_BASE_URL = 'https://api.z.ai/api/anthropic';
export const ZAI_DEFAULT_OPENAI_BASE_URL = 'https://api.z.ai/api/coding/paas/v4';
export const ZAI_DEFAULT_QUOTA_URL = 'https://api.z.ai/api/monitor/usage/quota/limit';

const ZAI_TOKEN_TYPES = new Set(['TOKENS_LIMIT', 'CREDIT_LIMIT']);
const ZAI_WINDOW_SECS: Record<string, number> = {
  '5h': 5 * 3600,
  '7d': 7 * 86400,
  'web/mo': 30 * 86400,
};

export function parseZaiQuotaWindows(payload: any): QuotaWindow[] {
  const limits: any[] = Array.isArray(payload?.data?.limits)
    ? payload.data.limits
    : Array.isArray(payload?.limits)
      ? payload.limits
      : [];
  const windows: QuotaWindow[] = [];

  for (const limit of limits) {
    const type = limit?.type;
    let label: string | null = null;
    if (type === 'TIME_LIMIT') label = 'web/mo';
    else if (ZAI_TOKEN_TYPES.has(type)) {
      if (limit?.unit === 3 || limit?.number === 5) label = '5h';
      else if (limit?.unit === 6 || limit?.number === 1) label = '7d';
      else label = 'tokens';
    } else if (typeof type === 'string' && type) {
      label = type.toLowerCase();
    }
    if (!label) continue;

    let usedPct: number | null = null;
    if (typeof limit.usage === 'number' && limit.usage > 0 && typeof limit.currentValue === 'number') {
      usedPct = (limit.currentValue / limit.usage) * 100;
    } else if (typeof limit.percentage === 'number') {
      usedPct = limit.percentage;
    }
    if (usedPct === null || !Number.isFinite(usedPct)) continue;

    let resetsAt: string | null = null;
    if (typeof limit.nextResetTime === 'number' && Number.isFinite(limit.nextResetTime)) {
      resetsAt = new Date(limit.nextResetTime).toISOString();
    } else if (typeof limit.nextResetTime === 'string' && limit.nextResetTime) {
      const ms = Date.parse(limit.nextResetTime);
      if (Number.isFinite(ms)) resetsAt = new Date(ms).toISOString();
    }
    const secs = ZAI_WINDOW_SECS[label];
    windows.push({
      windowLabel: label,
      usedPct: Math.max(0, Math.min(100, usedPct)),
      resetsAt,
      windowStart: secs ? computeWindowStart(resetsAt, secs) : null,
    });
  }
  return windows;
}

export function addEnvKeyAccount(opts: {
  provider: string;
  name: string;
  apiKey: string;
  targetHarness?: 'claude' | 'codex';
  baseUrl?: string;
  model?: string;
  label?: string;
  quotaUrl?: string;
  extraEnv?: Record<string, string>;
}): AccountRecord {
  const provider = opts.provider.toLowerCase();
  const targetHarness = opts.targetHarness ?? 'claude';
  const defaultBaseUrl =
    provider === 'zai'
      ? targetHarness === 'claude'
        ? ZAI_DEFAULT_ANTHROPIC_BASE_URL
        : ZAI_DEFAULT_OPENAI_BASE_URL
      : undefined;
  const defaultQuotaUrl = provider === 'zai' ? ZAI_DEFAULT_QUOTA_URL : undefined;

  const env: Record<string, string> = { ...(opts.extraEnv ?? {}) };
  if (opts.model) {
    if (targetHarness === 'claude') env.ANTHROPIC_MODEL = opts.model;
    else env.OPENAI_MODEL = opts.model;
  }

  return upsertAccount(
    {
      name: opts.name,
      provider,
      kind: 'env_key',
      label: opts.label ?? `${provider} (${targetHarness})`,
      envConfig: {
        apiKey: opts.apiKey,
        baseUrl: opts.baseUrl ?? defaultBaseUrl,
        targetHarness,
        env: Object.keys(env).length ? env : undefined,
        quotaUrl: opts.quotaUrl ?? defaultQuotaUrl,
      },
    },
    { setActive: true },
  );
}

export const zaiProvider: ProviderAdapter = {
  id: 'zai',
  kind: 'env_key',

  async login(): Promise<AccountRecord> {
    throw new Error('Z.AI is an API-key provider. Register it with: asx add zai <name> --api-key <key>');
  },

  hasCredential(account: AccountRecord): boolean {
    return Boolean(account.envConfig?.apiKey);
  },

  async fetchUsage(account: AccountRecord, signal?: AbortSignal): Promise<UsageResult> {
    const apiKey = account.envConfig?.apiKey;
    if (!apiKey) return { ok: false, windows: [], error: 'No API key configured' };
    const quotaUrl =
      account.envConfig?.quotaUrl ?? (account.provider === 'zai' ? ZAI_DEFAULT_QUOTA_URL : undefined);
    if (!quotaUrl) {
      // Non-Z.AI generic env_key provider without an explicit quotaUrl: never leak API key to api.z.ai
      return { ok: true, windows: [] };
    }

    try {
      const res = await fetch(quotaUrl, {
        headers: {
          Authorization: apiKey,
          Accept: 'application/json',
          'User-Agent': 'asx/2.0',
        },
        signal: usageTimeout(signal),
      });
      if (!res.ok) {
        return {
          ok: false,
          windows: [],
          httpStatus: res.status,
          unauthorized: res.status === 401,
          error: `HTTP ${res.status}`,
        };
      }
      const data = await res.json();
      return { ok: true, windows: parseZaiQuotaWindows(data) };
    } catch (err: any) {
      return { ok: false, windows: [], error: err?.message ?? String(err) };
    }
  },

  async refreshIfIdle(): Promise<RefreshResult> {
    return { ok: true, refreshed: false };
  },
};
