import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionTokens, SESSION_IDLE_MS } from './session-tokens.js';
import { GatewayStatsManager } from './stats.js';
import { RequestLog } from './request-log.js';
import { requestContext } from './request-context.js';
import { resetGatewayConfigCache } from './gateway-config.js';
import { startGatewayServer } from './server.js';

describe('SessionTokens', () => {
  it('issues, verifies, ends and idle-expires tokens', () => {
    const stats = new GatewayStatsManager(':memory:');
    let now = 1_000_000;
    const tokens = new SessionTokens(stats, () => now);
    const { session, token } = tokens.issue({ harness: 'claude', profile: 'ed.claude', host: 'mac', cwd: '/w' }, 'k_1');
    expect(token).toMatch(/^asxs_[A-Za-z0-9_-]{43}$/);
    expect(session.id).toMatch(/^s_[0-9a-f]{16}$/);
    expect(tokens.verify(token)).toEqual({ sessionId: session.id, keyId: 'k_1' });
    expect(tokens.verify('asxs_unknown')).toBeNull();

    now += SESSION_IDLE_MS - 1000;
    expect(tokens.verify(token)).not.toBeNull(); // used just before the limit: stays alive
    now += SESSION_IDLE_MS + 1000;
    expect(tokens.verify(token)).toBeNull();
    expect(stats.sessions.getSession(session.id)).toMatchObject({ endReason: 'idle' });

    const b = tokens.issue({ harness: 'codex' }, '');
    expect(tokens.end(b.session.id, 'exited')).toBe(true);
    expect(tokens.verify(b.token)).toBeNull();
    expect(tokens.end(b.session.id, 'revoked')).toBe(false);
  });

  it('attributes requests to the session and rolls them up per session', () => {
    const stats = new GatewayStatsManager(':memory:');
    const log = stats.sessions as RequestLog;
    const { session } = new SessionTokens(stats).issue({ harness: 'grok' }, 'k_1');
    requestContext.run({ keyId: 'k_1', endpoint: 'POST /v1/chat/completions', sessionId: session.id }, () => {
      log.recordRequest({ account: 'pg', provider: 'grok', model: 'grok-4.7', status: 'ok', input: 5, output: 7 });
      log.recordRequest({ account: 'pg', provider: 'grok', model: 'grok-4.7', status: 'upstream_error' });
    });
    const [row] = log.listSessions(0);
    expect(row).toMatchObject({ id: session.id, harness: 'grok', requests: 2, input: 5, output: 7, errors: 1, accounts: ['pg'], models: ['grok-4.7'] });
    expect(log.getRecent(5, { sessionId: session.id })).toHaveLength(2);
  });
});

describe('/api/sessions over HTTP', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-sess-'));
    process.env.ASX_GATEWAY_CONFIG = path.join(dir, 'gateway.json');
    fs.writeFileSync(process.env.ASX_GATEWAY_CONFIG, JSON.stringify({ apiKeys: [{ key: 'adm', scope: 'admin', id: 'k_a' }, { key: 'mgr', scope: 'manager', id: 'k_m' }] }));
    resetGatewayConfigCache();
  });
  afterEach(() => {
    process.env.ASX_GATEWAY_CONFIG = `${process.env.TMPDIR || '/tmp'}/asx-test-no-gateway.json`;
    resetGatewayConfigCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('issues a token that reaches the model APIs only, lists it, and ends it', async () => {
    const stats = new GatewayStatsManager(':memory:');
    const gw = await startGatewayServer({ port: 0, host: '127.0.0.1', stats } as any);
    try {
      const auth = (k: string) => ({ authorization: `Bearer ${k}` });
      const issued = await fetch(`${gw.url}/api/sessions`, { method: 'POST', headers: auth('mgr'), body: JSON.stringify({ harness: 'claude', profile: 'p', host: 'h', cwd: '/c' }) });
      expect(issued.status).toBe(201);
      const { token, session } = await issued.json();
      expect(session.keyId).toBe('k_m');
      expect((await fetch(`${gw.url}/v1/models`, { headers: auth(token) })).status).toBe(200);
      expect((await fetch(`${gw.url}/api/usage`, { headers: auth(token) })).status).toBe(403);
      expect((await fetch(`${gw.url}/api/sessions`, { method: 'POST', headers: auth(token), body: '{}' })).status).toBe(403);
      expect((await fetch(`${gw.url}/api/admin/overview`, { headers: auth(token) })).status).toBe(403);

      const list = await (await fetch(`${gw.url}/api/admin/sessions`, { headers: auth('mgr') })).json();
      expect(list.sessions).toMatchObject([{ id: session.id, harness: 'claude', host: 'h', cwd: '/c', state: 'active' }]);

      expect((await fetch(`${gw.url}/api/sessions/${session.id}`, { method: 'DELETE', headers: auth('mgr') })).status).toBe(200);
      expect((await fetch(`${gw.url}/v1/models`, { headers: auth(token) })).status).toBe(401);
      const after = await (await fetch(`${gw.url}/api/admin/sessions`, { headers: auth('mgr') })).json();
      expect(after.sessions[0].state).toBe('exited');

      // Deleting the issuing key ends its tokens' reach.
      const third = await (await fetch(`${gw.url}/api/sessions`, { method: 'POST', headers: auth('mgr'), body: '{}' })).json();
      expect((await fetch(`${gw.url}/v1/models`, { headers: auth(third.token) })).status).toBe(200);
      expect((await fetch(`${gw.url}/api/admin/keys/k_m`, { method: 'DELETE', headers: auth('adm') })).status).toBe(200);
      expect((await fetch(`${gw.url}/v1/models`, { headers: auth(third.token) })).status).toBe(401);
      const overview = await (await fetch(`${gw.url}/api/admin/overview`, { headers: auth('adm') })).json();
      expect(overview.you).toEqual({ scope: 'admin', keyId: 'k_a' });

      const second = await (await fetch(`${gw.url}/api/sessions`, { method: 'POST', headers: auth('adm'), body: '{}' })).json();
      expect((await fetch(`${gw.url}/api/admin/sessions/${second.session.id}/revoke`, { method: 'POST', headers: auth('adm') })).status).toBe(200);
      expect((await fetch(`${gw.url}/v1/models`, { headers: auth(second.token) })).status).toBe(401);
    } finally {
      await gw.stop();
    }
  });
});

describe('legacy scope', () => {
  it('reads a pre-release inference scope as manager instead of failing open', async () => {
    const { parseGatewayConfig, inboundKeys } = await import('./gateway-config.js');
    const cfg = parseGatewayConfig({ apiKeys: ['adm', { key: 'old', scope: 'inference' }], server: { publishHost: '0.0.0.0' } });
    expect(inboundKeys(cfg).map((k) => k.scope)).toEqual(['admin', 'manager']);
  });
});
