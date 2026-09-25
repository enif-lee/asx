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

// --- Latest-per-family default -------------------------------------------------
// With the whole catalog in view, only each family's newest release is on by
// default; a new version turns the previous one off without a table edit.
//   scope 'family'  newest version of the family, every variant of it
//                   (gpt-6-sol/luna/astra on → all gpt-5.6-* off)
//   scope 'line'    newest version per line (claude opus / sonnet / fable)
//   plain           variants (-1m, -thinking, -review, -code, dated ids aside)
//                   only when `plainOnly`
// Families not listed keep the age rule; ids listed in OFF_BY_DEFAULT are off.
interface FamilyRule {
  re: RegExp;          // groups: [line?, version, suffix?]
  scope: 'family' | 'line';
  plainOnly?: boolean; // variants after the version are off
}

const FAMILY_RULES: Record<string, FamilyRule> = {
  claude: { re: /^claude-(opus|sonnet|haiku|fable)-(\d+(?:\.\d+)?)(-.+)?$/, scope: 'line', plainOnly: true },
  'claude-alt': { re: /^claude-(\d+(?:\.\d+)?)-(fable|opus|sonnet)(-.+)?$/, scope: 'line', plainOnly: true },
  gpt: { re: /^gpt-()(\d+(?:\.\d+)?)(-(?!oss).+)?$/, scope: 'family' },
  'gpt-oss': { re: /^gpt-oss-()(\d+)b(-.+)?$/, scope: 'family' },
  gemini: { re: /^gemini-()(\d+(?:\.\d+)?)(-.+)?$/, scope: 'family' },
  glm: { re: /^glm-()(\d+(?:\.\d+)?)(-.+)?$/, scope: 'family' },
  grok: { re: /^grok-()(\d+(?:\.\d+)?)(-.+)?$/, scope: 'family' },
  kimi: { re: /^kimi-k()(\d+(?:\.\d+)?)(-.+)?$/, scope: 'family' },
  deepseek: { re: /^deepseek-v(?:(\d+(?:\.\d+)?)-)?(pro|flash)$/, scope: 'line' },
  swe: { re: /^swe-()(\d+(?:\.\d+)?)(-.+)?$/, scope: 'family', plainOnly: true },
  'muse-spark': { re: /^muse-spark-()(\d+(?:\.\d+)?)(-.+)?$/, scope: 'family' },
};

/** Unversioned or router aliases that stay hidden unless switched on by hand. */
const OFF_BY_DEFAULT = [/^default$/, /^inkling$/, /^composer-/, /^gemini-pro-agent$/, /^swe-check$/, /^opus-[\d.]+-review$/];

function versionNum(v: string): number {
  const [a, b = '0'] = v.split('.');
  return Number(a) * 1000 + Number(b);
}

interface Parsed { family: string; line: string; version: number; variant: string }

function parseForCatalog(id: string): Parsed | 'off' | undefined {
  if (OFF_BY_DEFAULT.some((re) => re.test(id))) return 'off';
  for (const [family, rule] of Object.entries(FAMILY_RULES)) {
    const m = id.match(rule.re);
    if (!m) continue;
    if (family === 'deepseek') return { family, line: m[2], version: versionNum(m[1] || '0'), variant: '' };
    if (family === 'claude-alt') return { family: 'claude', line: m[2], version: versionNum(m[1]), variant: (m[3] || '').replace(/^-\d{8}$/, '') };
    const variant = (m[3] || '').replace(/^-\d{8}$/, ''); // dated snapshot = same model
    return { family, line: rule.scope === 'line' ? m[1] : '', version: versionNum(m[2]), variant };
  }
  return undefined;
}

/**
 * Default-on set for a catalog: the newest release per family (or per line),
 * among the ids actually offered. Ids no rule recognizes are left out of the
 * decision (undefined → caller falls back to the age rule).
 */
export function latestPerFamily(ids: Iterable<string>): { on: Set<string>; decided: Set<string> } {
  const parsed = new Map<string, Parsed | 'off'>();
  const best = new Map<string, number>();
  for (const raw of ids) {
    const id = canonicalizeModelId(raw);
    const p = parseForCatalog(id);
    if (!p) continue;
    parsed.set(id, p);
    if (p === 'off') continue;
    const key = `${p.family}/${p.line}`;
    best.set(key, Math.max(best.get(key) ?? -1, p.version));
  }
  // A line trailing the family's newest major (haiku 4.5 next to opus 5.5) is a
  // stale line, not a current one.
  const topMajor = new Map<string, number>();
  for (const [key, v] of best) {
    const fam = key.split('/')[0];
    topMajor.set(fam, Math.max(topMajor.get(fam) ?? -1, Math.floor(v / 1000)));
  }
  const on = new Set<string>();
  for (const [id, p] of parsed) {
    if (p === 'off') continue;
    const rule = FAMILY_RULES[p.family] || FAMILY_RULES.claude;
    if (p.version !== best.get(`${p.family}/${p.line}`)) continue;
    if (Math.floor(p.version / 1000) < (topMajor.get(p.family) ?? 0)) continue;
    if (rule.plainOnly && p.variant) continue;
    on.add(id);
  }
  return { on, decided: new Set(parsed.keys()) };
}

/** Unknown release dates stay on. Older than `months` is off. */
export function defaultModelEnabled(modelId: string, now = Date.now()): boolean {
  const t = modelReleasedAt(modelId);
  if (t == null) return true;
  return t >= catalogCutoffMs(now);
}

/**
 * Explicit catalog toggle first. With the catalog's full id list, the default is
 * "newest of its family"; without it, or for
 * a family no rule knows, the age rule alone.
 */
export function isModelEnabled(
  policy: Pick<RoutePriorityPolicy, 'catalog'> | undefined,
  modelId: string,
  now = Date.now(),
  latest?: ReturnType<typeof latestPerFamily>,
): boolean {
  const id = canonicalizeModelId(modelId);
  const over = policy?.catalog?.[id];
  if (typeof over === 'boolean') return over;
  if (latest?.decided.has(id)) return latest.on.has(id);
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
