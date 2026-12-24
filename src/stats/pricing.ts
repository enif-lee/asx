import path from 'node:path';
import { withDirLock } from '../store/lock.js';
import { atomicWriteJson, readJsonSafe } from '../store/fsutil.js';
import { getAsxHome, getLocksDir } from '../store/paths.js';
import snapshot from './prices.json';

export const priceUrl = 'https://openrouter.ai/api/v1/models';
type Rates = {
  prompt: number;
  completion: number;
  input_cache_read?: number;
  input_cache_write?: number;
  input_cache_write_1h?: number;
  internal_reasoning?: number;
};
type Price = Rates & { overrides?: (Partial<Rates> & { min_prompt_tokens: number })[] };
export type Prices = { date: string; models: Record<string, Price> };

function rates(raw: Record<string, unknown>) {
  const result: Partial<Rates> = {};
  for (const key of ['prompt', 'completion', 'input_cache_read', 'input_cache_write', 'input_cache_write_1h', 'internal_reasoning'] as const) {
    const value = raw[key];
    if (value == null || value === '') continue;
    const rate = Number(value);
    if (!Number.isFinite(rate) || rate < 0) throw new Error('Invalid token price');
    result[key] = rate;
  }
  return result;
}

export async function refreshPrices(): Promise<Prices> {
  const response = await fetch(priceUrl, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error('OpenRouter returned HTTP ' + response.status);
  const { data } = await response.json() as { data: { id: string; pricing: Record<string, unknown> }[] };
  const models: Prices['models'] = {};
  for (const { id, pricing } of data) {
    if (!/^(openai|anthropic|google|x-ai)\//.test(id) || id.includes(':')) continue;
    const base = rates(pricing);
    if (base.prompt == null || base.completion == null) continue;
    const price: Price = { ...base, prompt: base.prompt, completion: base.completion };
    if (Array.isArray(pricing.overrides)) {
      price.overrides = pricing.overrides.filter(r => Number.isFinite(r.min_prompt_tokens))
        .map(r => ({ min_prompt_tokens: r.min_prompt_tokens, ...rates(r) }))
        .sort((a, b) => a.min_prompt_tokens - b.min_prompt_tokens);
    }
    models[id] = price;
  }
  for (const vendor of ['google', 'x-ai', 'anthropic', 'openai']) {
    if (!Object.keys(models).some(id => id.startsWith(vendor + '/'))) throw new Error('Incomplete OpenRouter price table');
  }
  return { date: new Date().toISOString().slice(0, 10), models };
}

export async function loadPrices(fetchPrices = refreshPrices): Promise<Prices> {
  const file = path.join(getAsxHome(), 'openrouter-prices.json');
  type Cache = Prices & { checkedAt: number };
  function read() {
    const data = readJsonSafe<Cache>(file);
    if (!data?.models || typeof data.date !== 'string') return null;
    const table = Object.values(data.models);
    if (!table.length || table.some(p => !Number.isFinite(p?.prompt) || !Number.isFinite(p?.completion))) return null;
    return data;
  }
  const fresh = (cached: Cache) => Date.now() - cached.checkedAt < 86_400_000;
  const cached = read();
  if (cached && fresh(cached)) return cached;
  return withDirLock(path.join(getLocksDir(), 'openrouter-prices.lock'), async () => {
    const latest = read();
    if (latest && fresh(latest)) return latest;
    let prices: Prices;
    try {
      prices = await fetchPrices();
    } catch {
      prices = latest?.models && latest.date >= snapshot.date ? latest : snapshot;
      console.error('OpenRouter unavailable. Using prices from ' + prices.date);
    }
    atomicWriteJson(file, { ...prices, checkedAt: Date.now() });
    return prices;
  });
}

export function priceId(model: string, prices: Prices): string | null {
  const name = model.toLowerCase().replace(/^models\//, '');
  const vendor = name.startsWith('claude-') ? 'anthropic' : name.startsWith('grok-') ? 'x-ai'
    : name.startsWith('gemini-') ? 'google' : 'openai';
  const id = name.includes('/') ? name : vendor + '/' + name;
  if (Object.hasOwn(prices.models, id)) return id;
  const normalized = id.replace(/-(xhigh|high|medium|low|thinking)$/, '')
    .replace(/-\d{4}-?\d{2}-?\d{2}$/, '')
    .replace(/^(anthropic\/claude-[a-z]+|x-ai\/grok)-(\d+)-(\d+)$/, '$1-$2.$3');
  return Object.hasOwn(prices.models, normalized) ? normalized : null;
}

// Input includes cache reads/writes. Output includes reasoning.
export interface Tokens {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  write1h?: number;
  calls?: number;
}

export function estimate(t: Tokens, price: Price): number {
  let p = price;
  for (const tier of price.overrides ?? []) {
    if (t.inputTokens / (t.calls ?? 1) >= tier.min_prompt_tokens) p = { ...p, ...tier };
  }
  const read = Math.min(t.cachedTokens, t.inputTokens);
  const write = Math.min(t.cacheWriteTokens, t.inputTokens - read);
  const long = Math.min(t.write1h ?? 0, write);
  const reasoning = Math.min(t.reasoningTokens, t.outputTokens);
  return (t.inputTokens - read - write) * p.prompt
    + read * (p.input_cache_read ?? p.prompt)
    + (write - long) * (p.input_cache_write ?? p.prompt)
    + long * (p.input_cache_write_1h ?? p.input_cache_write ?? p.prompt)
    + (t.outputTokens - reasoning) * p.completion
    + reasoning * (p.internal_reasoning ?? p.completion);
}
