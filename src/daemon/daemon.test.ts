import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderLinuxSystemdUnit, renderMacosPlist } from '../platform/os-service.js';
import { removeAccount, renameAccount, upsertAccount } from '../store/accounts.js';
import { getProfileDir } from '../store/paths.js';
import { StatsDb } from '../store/sqlite.js';
import { UsagePoller } from './poller.js';
import { startDaemonServer } from './server.js';
import { TranscriptIndexer } from './transcript-indexer.js';

let tmpHome: string;
const origAsxHome = process.env.ASX_HOME;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-v2-daemon-'));
  process.env.ASX_HOME = tmpHome;
  fs.writeFileSync(path.join(tmpHome, 'settings.json'), JSON.stringify({ systemSessions: false }));
});

afterEach(() => {
  if (origAsxHome === undefined) delete process.env.ASX_HOME;
  else process.env.ASX_HOME = origAsxHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('Phase 4 daemon, transcript indexer, FTS5 search, OS service', () => {
  it('incrementally indexes Claude & Codex transcripts into requests and FTS5 sessions', () => {
    const claudeDir = getProfileDir('claude', 'work');
    const claudeProj = path.join(claudeDir, 'projects', '-Users-demo-personal-asx');
    fs.mkdirSync(claudeProj, { recursive: true });
    upsertAccount({ name: 'work', provider: 'claude', kind: 'native_profile', profileDir: claudeDir });

    const claudeFile = path.join(claudeProj, 'sess-claude-01.jsonl');
    const lines1 = [
      JSON.stringify({
        type: 'user',
        cwd: '/Users/demo/personal/asx',
        timestamp: '2026-12-11T10:00:00Z',
        message: { content: 'Fix the keychain backoff logic in Bun' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-11T10:00:05Z',
        message: {
          id: 'msg_c1',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Updated macos-keychain.ts with 60s cooldown.' }],
          usage: { input_tokens: 500, output_tokens: 120, cache_read_input_tokens: 200, cache_creation_input_tokens: 50 },
        },
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(claudeFile, lines1, 'utf8');

    const codexDir = getProfileDir('codex', 'cx-work');
    const codexSess = path.join(codexDir, 'sessions', '2026', '12', '11');
    fs.mkdirSync(codexSess, { recursive: true });
    upsertAccount({ name: 'cx-work', provider: 'codex', kind: 'native_profile', profileDir: codexDir });

    const codexFile = path.join(codexSess, 'rollout-codex-01.jsonl');
    const codexLines = [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-11T11:00:00Z', payload: { cwd: '/Users/demo/personal/asx' } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-11T11:00:01Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Optimize SQLite WAL indexing' }] },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-11T11:00:04Z',
        payload: { type: 'token_count', model: 'gpt-5-codex', info: { last_token_usage: { input_tokens: 800, output_tokens: 150, cached_input_tokens: 100, reasoning_output_tokens: 40 } } },
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(codexFile, codexLines, 'utf8');

    const db = new StatsDb();
    try {
      const indexer = new TranscriptIndexer(db);
      const res1 = indexer.scanAll();
      expect(res1.filesScanned).toBe(2);
      expect(res1.requestsAdded).toBe(2);

      // Second scan without new lines must be a no-op
      const res2 = indexer.scanAll();
      expect(res2.requestsAdded).toBe(0);

      // Unified FTS5 search finds both Claude and Codex sessions
      const hits1 = db.searchSessions({ query: 'keychain' });
      expect(hits1).toHaveLength(1);
      expect(hits1[0]!.accountName).toBe('work');

      const hits2 = db.searchSessions({ query: 'SQLite' });
      expect(hits2).toHaveLength(1);
      expect(hits2[0]!.accountName).toBe('cx-work');
      expect(hits2[0]!.provider).toBe('codex');

      // Grok: transcript lines carry the text, the session's meta.json the workspace
      const grokDir = getProfileDir('grok', 'gk');
      upsertAccount({ name: 'gk', provider: 'grok', kind: 'native_profile', profileDir: grokDir });
      const grokTranscripts = path.join(grokDir, 'agent-host', 'projects', 'Users-demo-personal-asx', 'agent-transcripts', 'sess-grok-01');
      fs.mkdirSync(grokTranscripts, { recursive: true });
      fs.mkdirSync(path.join(grokDir, 'agent-host', 'sessions', 'sess-grok-01'), { recursive: true });
      fs.writeFileSync(
        path.join(grokDir, 'agent-host', 'sessions', 'sess-grok-01', 'meta.json'),
        JSON.stringify({ sessionId: 'sess-grok-01', workspacePaths: ['/Users/demo/personal/asx'] }),
      );
      fs.writeFileSync(
        path.join(grokTranscripts, 'sess-grok-01.jsonl'),
        JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: 'Port the launchd plist' }] } }) + '\n',
      );
      indexer.scanAll();
      const hits3 = db.searchSessions({ query: 'launchd' });
      expect(hits3).toHaveLength(1);
      expect(hits3[0]).toMatchObject({ sessionId: 'sess-grok-01', provider: 'grok', projectName: 'asx' });

      // A subagent transcript updates its parent session but the row keeps pointing at the main file
      const subDir = path.join(claudeProj, 'sess-claude-01', 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(
        path.join(subDir, 'agent-a1.jsonl'),
        JSON.stringify({ type: 'user', isSidechain: true, cwd: '/Users/demo/personal/asx', timestamp: '2026-12-11T10:01:00Z', message: { content: 'sub task' } }) + '\n',
      );
      indexer.scanAll();
      expect(db.searchSessions({ query: 'keychain' })[0]!.filePath).toBe(claudeFile);

      // A Codex chunk without session_meta still maps to the id in the file name
      const codexFile2 = path.join(codexSess, 'rollout-2026-12-11T12-00-00-0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000.jsonl');
      fs.writeFileSync(
        codexFile2,
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Tune the plist' }] } }) + '\n',
      );
      indexer.scanAll();
      expect(db.searchSessions({ query: 'plist' }).map((h) => h.sessionId)).toContain('0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000');

      // A session whose file is gone leaves the index; when the file comes back it is indexed in full again
      const parked = `${claudeFile}.away`;
      fs.renameSync(claudeFile, parked);
      indexer.scanAll();
      expect(db.searchSessions({ query: 'keychain' })).toHaveLength(0);
      expect(db.searchSessions({})).toHaveLength(3);
      fs.renameSync(parked, claudeFile);
      indexer.scanAll();
      expect(db.searchSessions({ query: 'keychain' })).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('commits requests, counts, search chunks and cursors together, even on retry', () => {
    const dir = path.join(getProfileDir('claude', 'work'), 'projects', 'example');
    fs.mkdirSync(dir, { recursive: true });
    upsertAccount({ name: 'work', provider: 'claude', kind: 'native_profile' });
    const file = path.join(dir, 'demo.jsonl');
    const line = (id: string) => JSON.stringify({
      type: 'assistant', message: { id, model: 'sample', content: '테스트 본문', usage: { input_tokens: 10 } },
    });
    fs.writeFileSync(file, line('first') + '\n' + line('second'));
    const db = new StatsDb();
    try {
      const indexer = new TranscriptIndexer(db);
      db.db.exec(`CREATE TRIGGER fail_cursor BEFORE INSERT ON transcript_cursors
        BEGIN SELECT RAISE(ABORT, 'failed cursor'); END`);
      expect(() => indexer.scanAll()).toThrow('failed cursor');
      expect(db.getCounters()).toEqual([]);
      expect(db.getRecentRequests()).toEqual([]);
      expect(db.searchSessions()).toEqual([]);
      db.db.exec('DROP TRIGGER fail_cursor');
      expect(indexer.scanAll().requestsAdded).toBe(1);
      fs.appendFileSync(file, '\n');
      expect(indexer.scanAll().requestsAdded).toBe(1);
      expect(indexer.scanAll().requestsAdded).toBe(0);
      expect(db.getCounters()[0]?.totalInput).toBe(20);
      const hits = db.searchSessions({ query: '테스 본문' });
      expect(hits).toHaveLength(1);
      expect(hits[0]?.messageCount).toBe(2);
      expect(hits[0]?.snippet).toContain('[본문]');
    } finally {
      db.close();
    }
  });

  it('serves /healthz, /api/accounts, /api/usage, /api/sessions, /api/stats on localhost', async () => {
    upsertAccount({ name: 'work', provider: 'claude', kind: 'native_profile' });
    const db = new StatsDb();
    const poller = new UsagePoller(db);
    const indexer = new TranscriptIndexer(db);
    const server = startDaemonServer({ port: 0, db, poller, indexer, dashboardDistDir: tmpHome });

    try {
      const base = `http://127.0.0.1:${server.port}`;
      const admin = await fetch(`${base}/dashboard/admin`, { redirect: 'manual' });
      expect(admin.status).toBe(302);
      expect(admin.headers.get('location')).toBe(`${base}/dashboard/`);

      const h = await fetch(`${base}/healthz`).then((r) => r.json());
      expect((h as any).ok).toBe(true);
      expect((h as any).version).toBe('2.0.0');

      const usage = await fetch(`${base}/api/usage?cached=1`).then((r) => r.json());
      expect(Array.isArray(usage)).toBe(true);
      expect((usage as any)[0].accountName).toBe('work');
      expect((usage as any)[0].resets).toBeNull();

      db.upsertPollState({
        accountName: 'work',
        nextPollAt: Date.now() + 60_000,
        backoffUntil: 0,
        lastError: null,
        consecutiveFailures: 0,
        resets: [{ label: 'Full reset', remaining: 1, expiresAt: '2026-12-26T00:00:00Z' }],
      });
      // Subsequent failure preserves last known resets
      db.upsertPollState({
        accountName: 'work',
        nextPollAt: Date.now() + 60_000,
        backoffUntil: Date.now() + 30_000,
        lastError: 'HTTP 503',
        consecutiveFailures: 1,
      });
      const usageWithResets = await fetch(`${base}/api/usage?cached=1`).then((r) => r.json());
      expect((usageWithResets as any)[0].resets).toEqual([
        { label: 'Full reset', remaining: 1, expiresAt: '2026-12-26T00:00:00Z' },
      ]);

      const sessions = await fetch(`${base}/api/sessions`).then((r) => r.json());
      expect(Array.isArray((sessions as any).sessions)).toBe(true);
      db.upsertSession({ accountName: 'system:codex', sessionId: 'demo', provider: 'codex', cwd: tmpHome,
        filePath: 'demo', title: 'temporary', firstPrompt: 'temporary', projectName: '', startedAt: 1, updatedAt: 1,
        messageCount: 1 }, 'temporary');
      const patch = { method: 'PATCH', body: JSON.stringify({ systemSessions: false }) };
      expect((await fetch(base + '/api/settings', { ...patch, headers: { origin: 'https://untrusted.invalid' } })).status).toBe(403);
      expect((await fetch(base + '/api/settings', patch)).ok).toBe(true);
      expect(db.searchSessions({ account: 'system:codex' })).toHaveLength(0);

      // Empty account/provider filter on /api/usage/refresh is rejected (does not refresh all)
      const badRefresh = await fetch(`${base}/api/usage/refresh?account=,`, { method: 'POST' });
      expect(badRefresh.status).toBe(400);
      const badProvRefresh = await fetch(`${base}/api/usage/refresh?provider=,`, { method: 'POST' });
      expect(badProvRefresh.status).toBe(400);
      // Uppercase provider alias normalizes cleanly
      const normRefresh = await fetch(`${base}/api/usage/refresh?provider=CLAUDE&due=1`, { method: 'POST' });
      expect(normRefresh.status).toBe(200);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  it('renders macOS Aqua LaunchAgent plist and Linux systemd unit targeting ~/.asx', () => {
    const plist = renderMacosPlist('/Users/demo/.bun/bin/bun', '/opt/asx/dist/asx-daemon.js');
    expect(plist).toContain('<string>Aqua</string>');
    expect(plist).toContain('<key>ASX_HOME</key>');
    expect(plist).toContain(tmpHome);

    const unit = renderLinuxSystemdUnit('/usr/bin/bun', '/opt/asx/dist/asx-daemon.js');
    expect(unit).toContain('ExecStart="/usr/bin/bun" run "/opt/asx/dist/asx-daemon.js"');
    expect(unit).toContain(`Environment="ASX_HOME=${tmpHome}"`);
  });
});

it('shares simultaneous refreshes between CLI and dashboard, caches errors, and publishes the next poll', async () => {
  let requests = 0;
  let fail = false;
  const provider = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch() {
      requests++;
      await Bun.sleep(120);
      if (fail) return new Response('', { status: 503 });
      return Response.json({ limits: [
        { type: 'TOKENS_LIMIT', unit: 3, percentage: 75, nextResetTime: Date.now() + 2.5 * 3600000 },
      ] });
    },
  });
  for (const name of ['one', 'two', 'disabled']) {
    upsertAccount({ name, provider: 'zai', kind: 'env_key', disabled: name === 'disabled',
      envConfig: { apiKey: 'test', targetHarness: 'codex', quotaUrl: provider.url.href } });
  }
  const db = new StatsDb();
  const poller = new UsagePoller(db);
  const server = startDaemonServer({ port: 0, db, poller, indexer: new TranscriptIndexer(db), dashboardDistDir: tmpHome });
  const base = `http://127.0.0.1:${server.port}`;
  fs.writeFileSync(path.join(tmpHome, 'daemon.pid'), String(process.pid));
  fs.writeFileSync(path.join(tmpHome, 'settings.json'), JSON.stringify({ daemonPort: server.port, dashboard: { accountOrder: ['two', 'one'] } }));
  try {
    const cli = Bun.spawn([process.execPath, path.join(import.meta.dir, '..', 'cli.ts'), 'u', 'one', '-r', '--json'],
      { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ASX_HOME: tmpHome } });
    const waitUntil = Date.now() + 3000;
    while (requests === 0 && Date.now() < waitUntil) await Bun.sleep(5);
    const [dashboard, manual] = await Promise.all([
      fetch(base + '/api/usage?refresh=1'),
      fetch(base + '/api/usage/refresh?account=one', { method: 'POST' }),
    ]);
    expect(await cli.exited).toBe(0);
    expect(await new Response(cli.stdout).json()).toMatchObject([{ accountName: 'one', windows: [{ usedPct: 75 }] }]);
    expect(requests).toBe(2);
    expect(await manual.json()).toMatchObject({ outcomes: [{ accountName: 'one', ok: true }] });
    expect(await dashboard.json()).toMatchObject([
      { accountName: 'two', headline: { windowLabel: '5h', level: 'danger' } },
      { accountName: 'one', headline: { usedPct: 75 } },
      { accountName: 'disabled', headline: null },
    ]);
    const next = Math.min(...['one','two'].map((a) => db.getPollState(a)!.nextPollAt));
    expect(Number(dashboard.headers.get('x-usage-next-refresh-at'))).toBe(next);
    expect(Number(manual.headers.get('x-usage-next-refresh-at'))).toBeGreaterThan(0);
    expect(await poller.pollAll(false)).toEqual([]);
    expect(requests).toBe(2);
    fail = true;
    const [, forced] = await Promise.all([poller.pollAll(false), poller.pollAll(true, { account: 'one' })]);
    expect(forced).toMatchObject([{ accountName: 'one', ok: false }]);
    expect(db.getPollState('one')?.lastError).toContain('503');
    expect(db.getPollState('one')!.backoffUntil).toBeGreaterThan(Date.now());
    expect(db.getQuotas('one')[0].usedPct).toBe(75);
    expect(await poller.pollAll(false)).toEqual([]);
    expect(requests).toBe(3);
  } finally {
    server.stop(true);
    provider.stop(true);
    db.close();
  }
});

it('discards in-flight quota responses after rename, re-login or removal', async () => {
  const db = new StatsDb();
  const poller = new UsagePoller(db);
  const provider = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(req) {
      const name = new URL(req.url).pathname.slice(1);
      if (name === 'relogin') {
        upsertAccount({ name, provider: 'zai', kind: 'env_key',
          envConfig: { apiKey: 'new', targetHarness: 'codex', quotaUrl: req.url } });
        return new Response('', { status: 401 });
      }
      if (name === 'removed') {
        removeAccount(name);
        db.deleteAccountData(name);
      } else {
        renameAccount(name, 'new');
        db.renameAccountData(name, 'new');
      }
      return Response.json({ limits: [{ type: 'TOKENS_LIMIT', unit: 3, percentage: 44 }] });
    },
  });
  try {
    for (const name of ['removed', 'old', 'relogin']) {
      upsertAccount({ name, provider: 'zai', kind: 'env_key',
        envConfig: { apiKey: 'test', targetHarness: 'codex', quotaUrl: provider.url.href + name } });
    }
    expect(await poller.pollAll(true)).toEqual([]);
    for (const name of ['removed', 'old', 'new', 'relogin']) {
      expect(db.getPollState(name)).toBeNull();
      expect(db.getQuotas(name)).toEqual([]);
    }
    expect(db.db.query('SELECT * FROM usage_history').all()).toEqual([]);
  } finally {
    provider.stop(true);
    db.close();
  }
});

it('cancels standalone live fetches without writing a failure or retaining the lock', async () => {
  const db = new StatsDb();
  const poller = new UsagePoller(db);
  const controller = new AbortController();
  let requests = 0;
  const provider = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch() {
      if (++requests === 1) {
        controller.abort();
        await Bun.sleep(1200);
      }
      return Response.json({ limits: [{ type: 'TOKENS_LIMIT', unit: 3, percentage: 44 }] });
    },
  });
  try {
    upsertAccount({ name: 'test', provider: 'zai', kind: 'env_key',
      envConfig: { apiKey: 'test', targetHarness: 'codex', quotaUrl: provider.url.href } });
    const start = Date.now();
    expect(await poller.pollAll(true, {}, controller.signal)).toEqual([]);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(db.getPollState('test')).toBeNull();
    expect(await poller.pollAll(true)).toMatchObject([{ ok: true }]);
    expect(db.getQuotas('test')[0].usedPct).toBe(44);
  } finally {
    provider.stop(true);
    db.close();
  }
});

it('proactively refreshes idle expired Codex accounts before polling and pauses on terminal relogin', async () => {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const mkJwt = (expSec: number) => `${b64({ alg: 'none' })}.${b64({ exp: expSec })}.sig`;
  const expiredJwt = mkJwt(Math.floor(Date.now() / 1000) - 120);
  const freshJwt = mkJwt(Math.floor(Date.now() / 1000) + 3600);

  const profileDir = getProfileDir('codex', 'cx-poll');
  fs.mkdirSync(profileDir, { recursive: true });
  upsertAccount({ name: 'cx-poll', provider: 'codex', kind: 'native_profile', profileDir });
  fs.writeFileSync(
    path.join(profileDir, 'auth.json'),
    JSON.stringify({ tokens: { access_token: expiredJwt, refresh_token: 'rt-1' } }),
  );

  let mode: 'ok' | 'revoked' = 'ok';
  let usageCalls = 0;
  let refreshCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url);
    if (u.includes('auth.openai.com/oauth/token')) {
      refreshCalls++;
      if (mode === 'revoked') {
        return new Response(JSON.stringify({ error: { code: 'refresh_token_reused' } }), { status: 401 });
      }
      return Response.json({ access_token: freshJwt, refresh_token: 'rt-2' });
    }
    if (u.includes('/wham/usage')) {
      usageCalls++;
      const auth = init?.headers?.Authorization ?? '';
      if (auth !== `Bearer ${freshJwt}`) return new Response('', { status: 401 });
      return Response.json({
        rate_limit: { primary_window: { used_percent: 22, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 86400 } },
      });
    }
    return new Response('', { status: 404 });
  }) as unknown as typeof fetch;

  const db = new StatsDb();
  const poller = new UsagePoller(db);
  try {
    // Proactive refresh succeeds before the very first usage request (no 401 round-trip)
    const [out1] = await poller.pollAll(true);
    expect(out1).toMatchObject({ accountName: 'cx-poll', ok: true, refreshed: true });
    expect(refreshCalls).toBe(1);
    expect(usageCalls).toBe(1);
    expect(db.getQuotas('cx-poll')[0]?.usedPct).toBe(22);

    // Revoked refresh token + 401 triggers terminal Re-login required with long backoff (6h)
    mode = 'revoked';
    fs.writeFileSync(
      path.join(profileDir, 'auth.json'),
      JSON.stringify({ tokens: { access_token: expiredJwt, refresh_token: 'rt-dead' } }),
    );
    const [out2] = await poller.pollAll(true);
    expect(out2).toMatchObject({ accountName: 'cx-poll', ok: false });
    expect(out2!.error).toContain('Re-login required');
    expect(refreshCalls).toBe(2); // proactive failed terminally; reactive did not double-call refresh
    const state = db.getPollState('cx-poll')!;
    expect(state.backoffUntil).toBeGreaterThan(Date.now() + 5 * 3600_000);
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});
