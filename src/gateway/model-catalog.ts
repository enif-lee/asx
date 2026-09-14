import { canonicalizeModelId } from '../proxy/model-id.js';
import type { RoutePriorityPolicy } from './route-priority.js';

/** First public release (UTC). Longest prefix wins; `prefix-` suffixes inherit. */
const RELEASED: Array<[string, string]> = [
  ['claude-fable-5.1', '2026-09-01'],
  ['claude-fable-5', '2026-06-09'],
  ['claude-opus-5', '2026-07-24'],
  ['claude-sonnet-5', '2026-06-30'],
  ['claude-opus-4.8', '2026-06-30'],
  ['claude-opus-4.7', '2026-04-16'],
  ['claude-sonnet-4.6', '2026-02-17'],
  ['claude-opus-4.6', '2026-02-05'],
  ['claude-opus-4.5', '2025-11-24'],
  ['claude-haiku-4.5', '2025-10-15'],
  ['claude-sonnet-4.5', '2025-09-29'],
  ['claude-sonnet-4', '2025-05-22'],
  ['claude-opus-4', '2025-05-22'],
  ['gpt-5.6', '2026-07-09'],
  ['gpt-5.5', '2026-04-23'],
  ['gpt-5.4-mini', '2026-03-17'],
  ['gpt-5.4-nano', '2026-03-17'],
  ['gpt-5.4', '2026-03-05'],
  ['gpt-5.3-codex', '2026-02-05'],
  ['gpt-5.2', '2025-12-11'],
  ['gpt-5.1', '2025-11-12'],
  ['gpt-5', '2025-08-07'],
  ['gemini-3.8-flash', '2026-09-02'],
  ['gemini-3.7-flash', '2026-08-13'],
  ['gemini-3.6-flash', '2026-07-21'],
  ['gemini-3.5-flash', '2026-05-19'],
  ['gemini-3.1-pro', '2026-02-19'],
  ['gemini-3-flash', '2025-12-17'],
  ['gemini-2.5', '2025-06-17'],
  ['gemini-2.0', '2024-12-11'],
  ['gemini-1.5', '2024-05-14'],
  ['glm-5.3', '2026-08-14'],
  ['glm-5.2', '2026-06-16'],
  ['glm-5.1', '2026-04-07'],
  ['glm-5', '2026-02-12'],
  ['glm-4.7', '2025-12-22'],
  ['glm-4.6', '2025-09-30'],
  ['glm-4.5', '2025-07-28'],
  ['grok-4.6', '2026-08-12'],
  ['grok-4.5', '2026-07-08'],
  ['kimi-k2.7', '2026-06-16'],
  ['kimi-k3', '2026-07-16'],
  ['composer-2.5', '2026-05-18'],
  ['muse-spark-1.3', '2026-09-03'],
];

export const MODEL_CATALOG_MAX_AGE_MONTHS = 6;

export function modelReleasedAt(modelId: string): number | undefined {
  const key = canonicalizeModelId(modelId);
  const ymd = key.match(/(?:^|[-.])((?:19|20)\d{2})(\d{2})(\d{2})(?:$|[-.])/);
  if (ymd) return Date.UTC(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
  let best: { n: number; t: number } | undefined;
  for (const [prefix, iso] of RELEASED) {
    if (key === prefix || key.startsWith(`${prefix}-`)) {
      const t = Date.parse(`${iso}T00:00:00Z`);
      if (!best || prefix.length > best.n) best = { n: prefix.length, t };
    }
  }
  return best?.t;
}

export function catalogCutoffMs(now = Date.now(), months = MODEL_CATALOG_MAX_AGE_MONTHS): number {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.getTime();
}

/** Unknown release dates stay on. Older than `months` is off. */
export function defaultModelEnabled(modelId: string, now = Date.now()): boolean {
  const t = modelReleasedAt(modelId);
  if (t == null) return true;
  return t >= catalogCutoffMs(now);
}

export function isModelEnabled(
  policy: Pick<RoutePriorityPolicy, 'catalog'> | undefined,
  modelId: string,
  now = Date.now(),
): boolean {
  const id = canonicalizeModelId(modelId);
  const over = policy?.catalog?.[id];
  if (typeof over === 'boolean') return over;
  return defaultModelEnabled(id, now);
}

export function setModelEnabled(
  policy: RoutePriorityPolicy,
  modelId: string,
  enabled: boolean,
): RoutePriorityPolicy {
  return {
    ...policy,
    catalog: { ...policy.catalog, [canonicalizeModelId(modelId)]: enabled },
  };
}

export function normalizeCatalog(raw: unknown): Record<string, boolean> {
  const catalog: Record<string, boolean> = {};
  if (!raw || typeof raw !== 'object') return catalog;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'boolean' && id.trim()) catalog[canonicalizeModelId(id)] = v;
  }
  return catalog;
}
