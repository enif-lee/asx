import chalk from 'chalk';
import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StatsDb } from '../store/sqlite.js';
import { transcriptFileHash } from '../daemon/transcript-indexer.js';
import { estimate, loadPrices, priceId, type Prices } from './pricing.js';
import { summarize } from './report.js';
import { renderStats } from './render.js';
import snapshot from './prices.json';

let home: string;
const original = process.env.ASX_HOME;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-stats-'));
  process.env.ASX_HOME = home;
});
afterEach(() => {
  if (original === undefined) delete process.env.ASX_HOME;
  else process.env.ASX_HOME = original;
  fs.rmSync(home, { recursive: true, force: true });
});

function write(file: string, ...records: unknown[]) {
  const target = path.join(home, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  return target;
}

function cli(...args: string[]) {
  return invoke('stats', ...args);
}

function invoke(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, path.join(import.meta.dir, '../cli.ts'), ...args], {
    env: { ...process.env, TZ: Intl.DateTimeFormat().resolvedOptions().timeZone, HOME: path.join(home, 'user'), NO_COLOR: '1' },
  });
  expect(result.stderr.toString()).toBe('');
  expect(result.exitCode).toBe(0);
  return result.stdout.toString();
}

it('refreshes cached prices once per 24 hours including concurrent invocations and falls back offline', async () => {
  let requests = 0;
  const fetchPrices = async () => {
    requests++;
    return { ...snapshot, date: '2099-01-01' };
  };
  const file = path.join(home, 'openrouter-prices.json');
  await Promise.all([loadPrices(fetchPrices), loadPrices(fetchPrices)]);
  expect(requests).toBe(1);
  const stale = { ...snapshot, checkedAt: Date.now() - 86_400_100 };
  write('openrouter-prices.json', stale);
  expect((await loadPrices(fetchPrices)).date).toBe('2099-01-01');
  expect(requests).toBe(2);
  const offline = async () => { throw new Error('offline'); };
  write('openrouter-prices.json', { ...stale, date: '2099-01-01' });
  expect((await loadPrices(offline)).date).toBe('2099-01-01');
  await loadPrices(fetchPrices);
  expect(requests).toBe(2);
  fs.unlinkSync(file);
  expect((await loadPrices(offline)).date).toBe(snapshot.date);
});

it('charges tiered rates with cached, write and reasoning subsets counted once', () => {
  const usage = { inputTokens: 100, cachedTokens: 60, cacheWriteTokens: 10, write1h: 2, outputTokens: 20, reasoningTokens: 5 };
  const price = { prompt: 1, completion: 2, input_cache_read: 0.1, input_cache_write: 1.5, input_cache_write_1h: 2,
    internal_reasoning: 3, overrides: [{ min_prompt_tokens: 100, prompt: 2 }] };
  expect(estimate(usage, price)).toBe(30 * 2 + 6 + 12 + 4 + 30 + 15);
  expect(estimate({ ...usage, calls: 2 }, price)).toBe(30 + 6 + 12 + 4 + 30 + 15);
  expect(priceId('claude-sonnet-4-5-20250929', snapshot)).toBe('anthropic/claude-sonnet-4.5');
  expect(priceId('unknown', snapshot)).toBeNull();
});

it('combines profile, default and archived history, preserving local dates and ignoring duplicate usage', () => {
  const prices: Prices = { date: '2099-01-01', models: {
    'openai/gpt-test': { prompt: 0.001, input_cache_read: 0.0001, completion: 0.002 },
    'anthropic/claude-test': { prompt: 0.001, completion: 0.002 },
  } };
  write('openrouter-prices.json', { ...prices, checkedAt: Date.now() });
  write('accounts.json', { active: {}, accounts: [
    { name: 'work', kind: 'native_profile', provider: 'codex', addedAt: '2025-01-01' },
  ] });
  const today = new Date();
  today.setHours(0, 0, 1, 0);
  const yesterday = new Date(today.getTime() - 2000).toISOString();
  const timestamp = today.toISOString();
  const event = (ts: string, n: number) => ({ type: 'event_msg', timestamp: ts,
    payload: { type: 'token_count', info: { total_token_usage: {
      input_tokens: 100 * n, cached_input_tokens: 50 * n, output_tokens: 10 * n, reasoning_output_tokens: 2 * n,
    } } },
  });
  const records = [{ type: 'session_meta', payload: { id: 'session' } },
    { type: 'turn_context', payload: { model: 'gpt-test' } }, event(yesterday, 1), event(timestamp, 1), event(timestamp, 2)];
  const file = write('profiles/codex/work/sessions/log.jsonl', ...records);
  write('user/.codex/sessions/copy.jsonl', ...records);
  const archived = 'rollout-2026-01-01T00-00-00-archived.jsonl';
  write('profiles/codex/work/archived_sessions/' + archived, { type: 'session_meta', payload: { id: 'archived' } },
    { type: 'turn_context', payload: { model: 'gpt-test' } }, event(timestamp, 1));
  write('user/.codex/sessions/system.jsonl', { type: 'session_meta', payload: { id: 'default' } },
    { type: 'turn_context', payload: { model: 'gpt-test' } }, event(timestamp, 1),
    event(new Date(Date.now() + 86_400_000).toISOString(), 2));
  const db = new StatsDb();
  const legacy = { ts: today.getTime(), accountName: 'work', provider: 'codex', model: 'codex',
    inputTokens: 10, cachedTokens: 0, outputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  db.recordRequest({ ...legacy, msgId: 'codex:' + transcriptFileHash(file) + ':42:2' });
  const oldFile = path.join(home, 'profiles/codex/work/sessions/2026/01/01', archived);
  db.recordRequest({ ...legacy, msgId: 'codex:' + transcriptFileHash(oldFile) + ':42:1' });
  db.recordRequest({ ...legacy, msgId: 'codex:future:42:2', ts: Date.now() + 86_400_000 });
  db.recordRequest({ ...legacy, msgId: 'codex:gone:42:2' });
  db.close();
  const msg = { type: 'assistant', timestamp, message: { id: 'msg1', model: 'claude-test',
    usage: { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } } };
  write('user/.claude/projects/project/session.jsonl', msg, msg);
  const result = JSON.parse(cli('--daily', '--json'));
  expect(result.daily.map((r: any) => r.requests)).toEqual([1, 5]);
  expect(result.totals).toMatchObject({ requests: 6, inputTokens: 430, outputTokens: 43, cachedTokens: 210,
    reasoningTokens: 8, totalTokens: 473, unpricedRequests: 1 });
  expect(result.totals.estimatedUsd).toBeCloseTo(4 * 0.075 + 0.026);
  expect(JSON.parse(cli('--daily', '--days', '1', '-p', 'codex', '--json')).totals.requests).toBe(4);
  expect(JSON.parse(cli('-a', 'system:codex', '--json')).totals.requests).toBe(1);
  expect(cli('--daily')).toContain('Est. USD');
  expect(cli('daily')).toBe(cli('--daily'));
  expect(cli('weekly')).toBe(cli('--weekly'));
  expect(cli('chart', '--weekly', '--metric', 'requests', '-p', 'codex')).toContain('Requests   █ codex');
  expect(cli('chart')).toContain('Total tokens');
  const cost = cli('chart', '--metric', 'cost');
  expect(cli('chart', '--cost')).toBe(cost);
  expect(invoke('usage', 'chart', '--cost')).toBe(cost);
  expect(invoke('u', 'c', '--cost', '--weekly', '-p', 'cl', '-a', 'system:claude'))
    .toBe(cli('chart', '--cost', '--weekly', '-a', 'system:claude'));
  expect(cli()).toContain('system:claude');
  const reused = new StatsDb();
  reused.recordRequest({ ...legacy, msgId: 'previous', provider: 'claude', cachedTokens: 90, cacheWriteTokens: 5 });
  reused.close();
  const scoped = JSON.parse(invoke('usage', 'chart', '--cost', '-a', 'work', '-p', 'cx', '--json'));
  expect(scoped.byProvider.map((p: any) => p.provider)).toEqual(['codex']);
  expect(JSON.parse(cli('-p', 'claude', '-a', 'work', '--json')).totals.inputTokens).toBe(105);
});

it('reads AGY, Gemini CLI and Grok per-turn metadata without double counting session totals', () => {
  write('openrouter-prices.json', { ...snapshot, checkedAt: Date.now() });
  const timestamp = new Date().toISOString();
  write('user/.gemini/antigravity-cli/brain/session/.system_generated/logs/transcript_full.jsonl',
    { step_index: 1, created_at: timestamp, model: 'gemini-4-neon-high', input_tokens: 15, cache_read_tokens: 80, output_tokens: 5 });
  const msg = { type: 'gemini', id: 'gem1', model: 'gemini-4-neon', timestamp, tokens: { input: 60, cached: 30, output: 15, thoughts: 5 } };
  write('user/.gemini/tmp/test/chats/session-test.json', { messages: [msg] });
  write('user/.gemini/tmp/test/chats/session-test.jsonl', msg, msg);
  write('user/.grok/agent-host/sessions/test/usage.json', {
    sessionId: 'test', session: { inputTokens: 555 },
    turns: [{ endedAt: timestamp, turnId: 'a', modelUsage: {
      'grok-4.7': { inputTokens: 100, cachedReadTokens: 75, outputTokens: 20, reasoningTokens: 10, modelCalls: 2 },
    } }],
  });
  const result = JSON.parse(cli('--json'));
  expect(result.totals).toMatchObject({ totalTokens: 300, cachedTokens: 185, requests: 4, unpricedRequests: 0 });
  expect(result.byAccount).toHaveLength(3);
  expect(result.totals.estimatedUsd).toBeGreaterThan(0);
  expect(fs.existsSync(path.join(home, 'stats.sqlite'))).toBe(false);
});

it('groups local weeks across years, splits providers and renders compact charts with gaps', () => {
  const day = (d: number) => new Date(2025, 11, d, 12).getTime();
  const base = { accountName: 'work', provider: 'codex', model: 'gpt-test', inputTokens: 123456,
    outputTokens: 10, cachedTokens: 5, cacheWriteTokens: 0, reasoningTokens: 0 };
  const records = [
    { ...base, ts: day(28) }, { ...base, ts: day(29) },
    { ...base, ts: day(32), model: 'unknown', provider: 'claude' },
    { ...base, ts: day(36), calls: 2 },
  ];
  const prices = { date: '2026-01-01', models: { 'openai/gpt-test': { prompt: 0.001, completion: 0.002 } } };
  const summary = summarize(records, prices, {});
  expect(summary.byAccount.map(a => [a.accountName, a.provider, a.requests])).toEqual([
    ['work', 'codex', 4], ['work', 'claude', 1],
  ]);
  expect(summary.weekly.map(r => r.week)).toEqual(['2025-12-22', '2025-12-29', '2026-01-05']);
  expect(summary.weekly[1]!.modelsUsed).toEqual(['gpt-test', 'unknown']);
  expect(summary.weekly[1]!.byProvider.map(p => p.requests)).toEqual([1, 1]);
  for (const group of [summary.daily, summary.weekly, summary.byModel, summary.byProvider, summary.byAccount]) {
    expect(group.reduce((n, r) => n + r.totalTokens, 0)).toBe(summary.totals.totalTokens);
    expect(group.reduce((n, r) => n + r.requests, 0)).toBe(5);
    expect(group.reduce((n, r) => n + (r.estimatedUsd ?? 0), 0)).toBeCloseTo(summary.totals.estimatedUsd!);
  }
  for (const width of [52, 80, 120]) {
    const report = renderStats(summary, day(28), day(36), 'weekly', undefined, width);
    for (const title of ['Providers', 'Accounts', 'Models', '2025-12-29–2026-01-04']) expect(report).toContain(title);
    const chart = renderStats(summary, day(28), day(36), 'daily', 'cost', width);
    expect(Math.max(...chart.split('\n').map(line => Bun.stringWidth(line)))).toBe(Math.min(width, 75));
    expect(report).toContain('─'.repeat(width));
    expect(chart).toMatch(/2025-12-30.*—/);
    expect(chart).toMatch(/2026-01-01.*N\/A/);
    for (const line of [report, chart].join('\n').split('\n')) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
  }
  const weekly = renderStats(summary, day(28), day(36), 'weekly', 'requests', 80);
  expect(Math.max(...weekly.split('\n').map(line => Bun.stringWidth(line)))).toBe(75);
  expect(weekly).toMatch(/2025-12-29–2026-01-04.*█.*▓.*2/);
});

it('keeps brand accents on bar segments and labels when the usage order changes', () => {
  const ts = Date.now();
  const row = { ts, model: 'test', inputTokens: 100, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  const level = chalk.level;
  try {
    chalk.level = 3;
    for (const order of [['claude', 'codex'], ['codex', 'claude']]) {
      const summary = summarize(order.map((provider, i) => ({ ...row, provider, accountName: provider, inputTokens: 100 - i })),
        { date: '2026-01-01', models: {} }, {});
      const output = renderStats(summary, ts, ts, 'daily', 'tokens', 120);
      for (const [provider, hex] of [['claude', '#D97757'], ['codex', '#10A37F']] as const) {
        const symbol = order.indexOf(provider) === 0 ? '█' : '▓';
        expect(output).toContain(chalk.hex(hex)(symbol + ' ' + provider));
        const bars = output.split('\n').find(line => line.includes('│'))!;
        expect(bars).toContain(chalk.hex(hex)(symbol.repeat(bars.split(symbol).length - 1)));
      }
    }
  } finally { chalk.level = level; }
});
