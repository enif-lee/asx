import type { UsageScope } from '../daemon/poller.js';
import { renderStats, type metrics } from './render.js';
import { localDateKey } from '../integrations/slack-report.js';
import { history, type Usage } from './history.js';
import { estimate, loadPrices, priceId, priceUrl, type Prices } from './pricing.js';

function empty() {
  return {
    requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
    cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    estimatedUsd: null as number | null, unpricedRequests: 0,
  };
}
export type Totals = ReturnType<typeof empty>;

function add(row: Totals, u: Usage, cost: number | null) {
  row.requests += u.calls ?? 1;
  row.inputTokens += u.inputTokens;
  row.outputTokens += u.outputTokens;
  row.totalTokens += u.inputTokens + u.outputTokens;
  row.cachedTokens += u.cachedTokens;
  row.cacheWriteTokens += u.cacheWriteTokens;
  row.reasoningTokens += u.reasoningTokens;
  if (cost == null) row.unpricedRequests += u.calls ?? 1;
  else row.estimatedUsd = (row.estimatedUsd ?? 0) + cost;
}

function group() {
  return { ...empty(), modelsUsed: [] as string[] };
}

function providerGroup(provider: string) {
  return { ...group(), provider };
}

function period() {
  return { ...group(), byProvider: [] as ReturnType<typeof providerGroup>[] };
}

function monday(ts: number) {
  const d = new Date(ts);
  d.setDate(d.getDate() - (d.getDay() + 6) % 7);
  return localDateKey(d.getTime());
}

export function summarize(records: Iterable<Usage>, prices: Prices, filters: UsageScope) {
  const totals = empty();
  const accounts = new Map<string, ReturnType<typeof providerGroup> & { accountName: string }>();
  const providers = new Map<string, ReturnType<typeof providerGroup>>();
  const dates = new Map<string, ReturnType<typeof period>>();
  const weeks = new Map<string, ReturnType<typeof period>>();
  const models = new Map<string, Totals & { model: string; priceId: string | null }>();
  for (const u of records) {
    if (filters.accounts && !filters.accounts.includes(u.accountName)) continue;
    if (filters.providers && !filters.providers.includes(u.provider)) continue;
    if (filters.account && filters.account !== u.accountName) continue;
    if (filters.provider && filters.provider !== u.provider) continue;
    const { accountName, provider, model } = u;
    const day = localDateKey(u.ts);
    const week = monday(u.ts);
    const id = priceId(model, prices);
    const cost = id ? estimate(u, prices.models[id]!) : null;
    const accountKey = JSON.stringify([provider, accountName]);
    const account = accounts.get(accountKey) ?? { ...providerGroup(provider), accountName };
    const source = providers.get(provider) ?? providerGroup(provider);
    const date = dates.get(day) ?? period();
    const weekly = weeks.get(week) ?? period();
    const modelRow = models.get(model) ?? { ...empty(), model, priceId: id };
    add(totals, u, cost);
    add(modelRow, u, cost);
    const rows = [account, source, date, weekly];
    for (const bucket of [date, weekly]) {
      let row = bucket.byProvider.find(r => r.provider === provider);
      if (!row) {
        row = providerGroup(provider);
        bucket.byProvider.push(row);
      }
      rows.push(row);
    }
    for (const row of rows) {
      add(row, u, cost);
      if (!row.modelsUsed.includes(model)) row.modelsUsed.push(model);
    }
    accounts.set(accountKey, account);
    providers.set(provider, source);
    dates.set(day, date);
    weeks.set(week, weekly);
    models.set(model, modelRow);
  }
  const byUsage = (a: Totals, b: Totals) => b.totalTokens - a.totalTokens;
  for (const bucket of [...dates.values(), ...weeks.values()]) bucket.byProvider.sort(byUsage);
  return {
    totals,
    byAccount: [...accounts.values()].sort((a, b) => b.requests - a.requests),
    byProvider: [...providers.values()].sort(byUsage),
    daily: [...dates.keys()].sort().map(day => ({ day, ...dates.get(day)! })),
    weekly: [...weeks.keys()].sort().map(week => ({ week, ...weeks.get(week)! })),
    byModel: [...models.values()].sort(byUsage),
    pricing: { source: priceUrl, date: prices.date, currency: 'USD' },
  };
}

export type Summary = ReturnType<typeof summarize>;
export const views = ['daily', 'weekly', 'chart'] as const;
type View = typeof views[number];

export async function runStats(opts: UsageScope & { days?: string; cost?: boolean; view?: View; metric?: typeof metrics[number]; daily?: boolean; weekly?: boolean; json?: boolean }) {
  const chart = opts.view === 'chart';
  if (opts.cost && !chart) throw new Error('Use --cost with asx stats chart');
  if (opts.cost && opts.metric && opts.metric !== 'cost') throw new Error('Choose either --cost or --metric');
  if (opts.metric && !chart) throw new Error('Use --metric with asx stats chart');
  const weekly = opts.weekly || opts.view === 'weekly';
  const daily = opts.daily || opts.view === 'daily' || (chart && !weekly);
  if (daily && weekly) throw new Error('Choose daily or weekly, not both.');
  const now = new Date();
  // Monday of the first of four calendar weeks, including this week.
  const days = Number(opts.days ?? (weekly ? 3 * 7 + 1 + (now.getDay() + 6) % 7 : 7));
  if (!Number.isSafeInteger(days) || days < 1) throw new Error('--days must be a positive integer');
  const since = daily || weekly
    ? new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1).getTime()
    : now.getTime() - days * 86_400_000;
  if (!Number.isFinite(since)) throw new Error('Invalid date range');
  const provider = opts.provider ?? (opts.providers?.length === 1 ? opts.providers[0] : undefined);
  const [records, prices] = await Promise.all([history(since, now.getTime(), provider), loadPrices()]);
  const summary = summarize(records, prices, opts);
  if (opts.json) {
    console.log(JSON.stringify({ days, ...summary }, null, 2));
    return;
  }
  const period = weekly ? 'weekly' : daily ? 'daily' : undefined;
  const metric = opts.cost ? 'cost' : opts.metric ?? 'tokens';
  console.log(renderStats(summary, since, now.getTime(), period, chart ? metric : undefined));
}
