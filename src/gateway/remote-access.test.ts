import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { checkInboundAuth, isCrossOrigin, requiredScope, scopeAllows } from './inbound-auth.js';
import { exposureError, inboundKeys, isExposed, isLoopbackHost, parseGatewayConfig, setGatewayConfigOverride, gatewayClientKey } from './gateway-config.js';
import { startGatewayServer } from './server.js';
import { buildVaultRunArgs, containerExecSpec, planVaultContainerAction, publishedHostFromBindings } from '../docker/container.js';
import { ptyArgv, runInPty, type PtyBridge } from './login-socket.js';
import { gatewayTarget } from '../client/target.js';
import { streamLogin } from '../client/remote-login.js';
import { usageTextFromRow } from '../client/remote-api.js';

afterEach(() => {
  setGatewayConfigOverride(null);
  delete process.env.ASX_GATEWAY_URL;
  delete process.env.ASX_GATEWAY_KEY;
  vi.restoreAllMocks();
});

describe('key roles', () => {
  const keys = ['legacy', { key: 'mgr', scope: 'manager' as const }, { key: 'adm', scope: 'admin' as const }];
  const verify = (t: string) => (t === 'asxs_live' ? { sessionId: 's_1', keyId: 'k_m' } : null);

  it('treats a bare string key and no keys as admin; session tokens resolve to their session', () => {
    expect(checkInboundAuth({ headers: { authorization: 'Bearer legacy' }, url: '/' }, keys)).toMatchObject({ ok: true, scope: 'admin' });
    expect(checkInboundAuth({ headers: {}, url: '/' }, [])).toEqual({ ok: true, scope: 'admin' });
    expect(checkInboundAuth({ headers: { 'x-api-key': 'mgr' }, url: '/' }, keys)).toMatchObject({ ok: true, scope: 'manager', keyId: expect.stringMatching(/^k_[0-9a-f]{10}$/) });
    expect(checkInboundAuth({ headers: { 'x-api-key': 'nope' }, url: '/' }, keys).ok).toBe(false);
    expect(checkInboundAuth({ headers: { authorization: 'Bearer asxs_live' }, url: '/' }, keys, verify)).toEqual({ ok: true, scope: 'session', keyId: 'k_m', sessionId: 's_1' });
    expect(checkInboundAuth({ headers: { authorization: 'Bearer asxs_dead' }, url: '/' }, keys, verify).ok).toBe(false);
    // Keyless: everyone is trusted, a live token still names its session.
    expect(checkInboundAuth({ headers: { authorization: 'Bearer asxs_live' }, url: '/' }, [], verify)).toEqual({ ok: true, scope: 'admin', keyId: 'k_m', sessionId: 's_1' });
  });

  it('gives sessions the model APIs, managers the gateway API, admins API keys', () => {
    expect(requiredScope('POST', '/v1/messages')).toBe('session');
    expect(requiredScope('POST', '/exa.api_server_pb.ApiServerService/GetChatMessage')).toBe('session');
    expect(requiredScope('GET', '/api/usage')).toBe('manager');
    expect(requiredScope('PUT', '/api/settings')).toBe('manager');
    expect(requiredScope('GET', '/api/login')).toBe('manager');
    expect(requiredScope('GET', '/api/admin/keys')).toBe('manager');
    expect(requiredScope('POST', '/api/admin/keys')).toBe('admin');
    expect(requiredScope('DELETE', '/api/admin/keys/k_1')).toBe('admin');
    expect(scopeAllows('session', 'manager')).toBe(false);
    expect(scopeAllows('manager', 'manager')).toBe(true);
    expect(scopeAllows('manager', 'admin')).toBe(false);
    expect(scopeAllows('admin', 'admin')).toBe(true);
  });

  it('normalizes keys and prefers an admin key for host clients', () => {
    const cfg = parseGatewayConfig({ apiKeys: [{ key: 'mgr', scope: 'manager' }, 'adm'] });
    expect(inboundKeys(cfg)).toEqual([{ key: 'mgr', scope: 'manager' }, { key: 'adm', scope: 'admin' }]);
    setGatewayConfigOverride(cfg);
    expect(gatewayClientKey()).toBe('adm');
    process.env.ASX_GATEWAY_KEY = 'env';
    expect(gatewayClientKey()).toBe('env');
  });
});

describe('exposure', () => {
  it('detects loopback hosts', () => {
    for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]']) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ['0.0.0.0', '100.64.1.2', '192.168.0.10']) expect(isLoopbackHost(h)).toBe(false);
  });

  it('fails closed when exposed without keys', () => {
    expect(exposureError(parseGatewayConfig({}))).toBeUndefined();
    const open = parseGatewayConfig({ server: { publishHost: '0.0.0.0' } });
    expect(isExposed(open)).toBe(true);
    expect(exposureError(open)).toMatch(/apiKeys is empty/);
    expect(exposureError(parseGatewayConfig({ server: { publishHost: '0.0.0.0' }, apiKeys: ['k'] }))).toBeUndefined();
  });

  it('publishes on the configured host and recreates when it changes', () => {
    expect(buildVaultRunArgs({ port: 8080, hostConfigDir: '/tmp/x', publishHost: '100.64.0.5' })).toContain('100.64.0.5:8080:8080');
    expect(buildVaultRunArgs({ port: 8080, hostConfigDir: '/tmp/x' })).toContain('127.0.0.1:8080:8080');
    const base = { exists: true, status: 'running' as const, labeled: true, publishedPort: 8080, requestedPort: 8080, hasConfigMount: true };
    expect(planVaultContainerAction({ ...base, publishedHost: '127.0.0.1', requestedHost: '127.0.0.1' })).toBe('reuse');
    expect(planVaultContainerAction({ ...base, publishedHost: '127.0.0.1', requestedHost: '0.0.0.0' })).toBe('recreate');
    expect(planVaultContainerAction({ ...base, publishedHost: '', requestedHost: '0.0.0.0' })).toBe('reuse');
    expect(publishedHostFromBindings({ '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }] })).toBe('127.0.0.1');
  });
});

describe('in-container exec', () => {
  it('switches to the vault user with runuser and its home env', () => {
    const { argv, env } = containerExecSpec(['id'], { user: 'pg', env: { FOO: '1' } });
    expect(argv).toEqual(['runuser', '-u', 'pg', '--', 'id']);
    expect(env.HOME).toBe('/home/pg');
    expect(env.FOO).toBe('1');
    expect(containerExecSpec(['id'], {}).argv).toEqual(['id']);
  });
});

describe('login PTY', () => {
  it('quotes the command for script -c and sets the window size', () => {
    const argv = ptyArgv(['/bin/login', "it's", 'a b'], 100, 30);
    expect(argv.slice(0, 2)).toEqual(['script', '-qfec']);
    expect(argv[2]).toBe(`stty cols 100 rows 30 2>/dev/null; exec '/bin/login' 'it'\\''s' 'a b'`);
    expect(argv[3]).toBe('/dev/null');
  });

  it('bridges output and keystrokes and kills the process group on disconnect', async () => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const written: Buffer[] = [];
    child.stdin = { write: (b: Buffer) => written.push(b) };
    child.pid = 4242;
    let spawnOpts: any;
    const fakeSpawn: any = (_cmd: string, _args: string[], o: any) => { spawnOpts = o; return child; };
    const killed: Array<[number, string]> = [];
    vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig: string) => { killed.push([pid, sig]); return true; }) as any);
    const sent: Buffer[] = [];
    let input: (b: Buffer) => void = () => {};
    let close: () => void = () => {};
    const bridge: PtyBridge = {
      send: (b) => sent.push(b),
      event: () => {},
      onInput: (cb) => { input = cb; },
      onClose: (cb) => { close = cb; },
      closed: () => false,
    };
    const done = runInPty(['cursor-agent', 'login'], { user: 'pc', timeout: 60_000 }, bridge, { cols: 80, rows: 24 }, fakeSpawn);
    expect(spawnOpts.detached).toBe(true);
    child.stdout.write('Press q');
    input(Buffer.from('q'));
    await new Promise((r) => setImmediate(r));
    expect(Buffer.concat(sent).toString()).toBe('Press q');
    expect(Buffer.concat(written).toString()).toBe('q');
    close();
    expect(killed).toEqual([[-4242, 'SIGHUP']]);
    child.emit('close', null, 'SIGHUP');
    expect((await done).code).toBe(128);
  });
});

describe('client target', () => {
  it('is local by default and remote when a URL is set', () => {
    expect(gatewayTarget()).toMatchObject({ url: 'http://127.0.0.1:8080', remote: false });
    process.env.ASX_GATEWAY_URL = 'https://asx.example.ts.net/';
    process.env.ASX_GATEWAY_KEY = 'k';
    expect(gatewayTarget()).toEqual({ url: 'https://asx.example.ts.net', key: 'k', remote: true });
  });

  it('renders usage windows in the adapters\' text shape', () => {
    const text = usageTextFromRow({
      accountName: 'a', provider: 'codex', requestCount: 0, totalTokens: 0, na: false,
      windows: [{ label: '7d', usedPct: 45, elapsedPct: 30, resetLabel: '6d left', note: '' }],
    });
    expect(text).toMatch(/^7d: .* used 45\.0% - 6d left$/);
  });
});

describe('streamLogin', () => {
  it('sends keystrokes up, writes PTY output and returns the exit event', async () => {
    const server = http.createServer();
    const wss = new WebSocketServer({ server, path: '/api/login' });
    const received: string[] = [];
    let seenQuery = '';
    let seenAuth = '';
    wss.on('connection', (ws, req) => {
      seenQuery = req.url || '';
      seenAuth = String(req.headers.authorization || '');
      ws.send(Buffer.from('Paste code: '), { binary: true });
      ws.send(JSON.stringify({ type: 'status', message: 'installing' }));
      ws.on('message', (d, isBinary) => {
        if (!isBinary) return;
        received.push(d.toString());
        if (d.toString().includes('\r')) {
          ws.send(JSON.stringify({ type: 'exit', code: 0, account: 'me.claude' }));
          ws.close();
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as any).port;
    process.env.ASX_GATEWAY_URL = `http://127.0.0.1:${port}`;
    process.env.ASX_GATEWAY_KEY = 'adm';
    const stdin: any = new PassThrough();
    const stdout: any = new PassThrough();
    const stderr: any = new PassThrough();
    stdout.columns = 120;
    stdout.rows = 40;
    let out = '';
    let err = '';
    stdout.on('data', (c: Buffer) => { out += c; });
    stderr.on('data', (c: Buffer) => { err += c; });
    const pending = streamLogin({ provider: 'claude', name: 'me.claude' }, { stdin, stdout, stderr });
    await new Promise((r) => setTimeout(r, 100));
    stdin.write('abc');
    stdin.write('\r');
    const res = await pending;
    server.close();
    expect(res).toEqual({ code: 0, account: 'me.claude', error: undefined });
    expect(out).toBe('Paste code: ');
    expect(err).toContain('installing');
    expect(received.join('')).toBe('abc\r');
    expect(seenQuery).toContain('provider=claude');
    expect(seenQuery).toContain('cols=120');
    expect(seenAuth).toBe('Bearer adm');
  });
});

describe('hardening', () => {
  it('flags browser requests from another origin', () => {
    expect(isCrossOrigin({ headers: { host: '127.0.0.1:8080' } })).toBe(false);
    expect(isCrossOrigin({ headers: { host: '127.0.0.1:8080', origin: 'http://127.0.0.1:8080' } })).toBe(false);
    expect(isCrossOrigin({ headers: { host: '127.0.0.1:8080', origin: 'https://evil.example' } })).toBe(true);
    // A forwarded host counts only when keys guard the gateway (any page can set the header).
    expect(isCrossOrigin({ headers: { host: '127.0.0.1:8080', origin: 'https://asx.ts.net', 'x-forwarded-host': 'asx.ts.net' } }, true)).toBe(false);
    expect(isCrossOrigin({ headers: { host: '127.0.0.1:8080', origin: 'https://asx.ts.net', 'x-forwarded-host': 'asx.ts.net' } })).toBe(true);
    expect(isCrossOrigin({ headers: { host: '127.0.0.1:8080', origin: 'null' } })).toBe(true);
  });

  it('answers 500 for a malformed escape and refuses cross-origin management calls', async () => {
    setGatewayConfigOverride(parseGatewayConfig({ apiKeys: ['adm', { key: 'mgr', scope: 'manager' }] }));
    const gw = await startGatewayServer({ port: 0, host: '127.0.0.1' } as any);
    try {
      const url = gw.url;
      const bad = await fetch(`${url}/api/accounts/%E0%A4%A`, { method: 'DELETE', headers: { authorization: 'Bearer adm' } });
      expect(bad.status).toBe(500);
      expect((await fetch(`${url}/healthz`)).status).toBe(200);
      const cross = await fetch(`${url}/api/accounts/rename`, { method: 'POST', headers: { authorization: 'Bearer adm', origin: 'https://evil.example' }, body: '{}' });
      expect(cross.status).toBe(403);
      const ifExpired = await fetch(`${url}/api/refresh/nobody?ifExpired=1`, { method: 'POST', headers: { authorization: 'Bearer mgr' } });
      expect(ifExpired.status).toBe(200);
      const plan = await (await fetch(`${url}/api/launch-plan?profile=x`, { headers: { authorization: 'Bearer mgr' } })).json();
      expect(plan.profile).toBe('x');
      expect(Array.isArray(plan.launchModels)).toBe(true);
    } finally {
      await gw.stop();
    }
  });
});
