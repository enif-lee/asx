import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { CommonEvent, StreamCtx } from '../proxy/types.js';
import { pickAgent, pickBackend } from '../proxy/adapters/index.js';
import { defaultTokenManager } from './token-manager.js';
import { defaultStatsManager } from './stats.js';
import { buildVirtualModels, parseModelRoute } from './models.js';
import { getActive, listAccounts } from '../storage/account-store.js';
import { dlog } from '../utils/log.js';
import { buildUsageRows } from './usage.js';
import { generateDashboardHtml } from './dashboard-html.js';
export { generateDashboardHtml };

export interface GatewayServerOptions {
  port?: number;
  host?: string;
  defaultProfile?: string;
}

export interface GatewayHandle {
  port: number;
  url: string;
  server: http.Server;
  stop: () => Promise<void>;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function detectSourceProvider(urlPath: string, req: http.IncomingMessage): string {
  if (urlPath.includes('/messages')) return 'claude';
  if (urlPath.includes('/responses')) return 'codex';
  if (urlPath.includes('/generateContent')) return 'gemini';
  if (urlPath.includes('/chat/completions') || urlPath.includes('/completions')) {
    const ua = req.headers['user-agent'] || '';
    if (ua.includes('Codex') || ua.includes('codex')) return 'codex';
    return 'codex'; // OpenAI/Codex wire compatible
  }
  return 'codex';
}


export async function startGatewayServer(opts: GatewayServerOptions = {}): Promise<GatewayHandle> {
  const port = opts.port || Number(process.env.ASX_GATEWAY_PORT) || 8080;
  const host = opts.host || '127.0.0.1';

  const server = http.createServer(async (req, res) => {
    const reqId = randomUUID().slice(0, 8);
    const urlPath = (req.url || '').split('?')[0];

    // CORS Headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 1. Healthcheck
    if ((req.method === 'GET' || req.method === 'HEAD') && (urlPath === '/healthz' || urlPath === '/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'asx-gateway', port }));
      return;
    }

    // 2. Web Dashboard UI
    if ((req.method === 'GET' || req.method === 'HEAD') && (urlPath === '/dashboard' || urlPath === '/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(generateDashboardHtml(port));
      return;
    }

    // 3. Desktop / Dashboard REST API: Accounts
    if (req.method === 'GET' && urlPath === '/api/accounts') {
      const accounts = await defaultTokenManager.listAllAccounts();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(accounts));
      return;
    }

    // 4. Desktop / Dashboard REST API: Stats
    if (req.method === 'GET' && urlPath === '/api/stats') {
      const stats = defaultStatsManager.getAll();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(stats));
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/usage') {
      const accounts = await defaultTokenManager.listAllAccounts();
      const rows = buildUsageRows(accounts, defaultStatsManager.getAll());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
      return;
    }

    // 5. Desktop / Dashboard REST API: Manual Token Refresh
    if (req.method === 'POST' && urlPath.startsWith('/api/refresh/')) {
      const accountName = decodeURIComponent(urlPath.replace('/api/refresh/', ''));
      try {
        const cred = await defaultTokenManager.getCredential(accountName, true);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: !!cred, accountName }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || err }));
      }
      return;
    }

    // 6. Models API (GET /v1/models or GET /models)
    if (req.method === 'GET' && /\/(v1\/|v1beta\/)?models\/?$/.test(urlPath)) {
      const virtualModels = buildVirtualModels();
      const responseData = {
        object: 'list',
        data: virtualModels.map((m) => ({
          id: m.id,
          object: 'model',
          created: 1700000000,
          owned_by: m.accountName,
          display_name: m.displayName,
        })),
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(responseData));
      return;
    }

    // 7. Inference Endpoints (/chat/completions, /messages, /responses, etc.)
    const isInference = req.method === 'POST' && (
      /\/(v1\/)?responses\/?$/.test(urlPath)
      || /\/(v1\/)?messages\/?$/.test(urlPath)
      || /\/(v1\/)?chat\/completions\/?$/.test(urlPath)
      || /\/(v1\/)?completions\/?$/.test(urlPath)
      || /\/(v1beta\/)?models\/[^/]+:(streamGenerateContent|generateContent)\/?$/.test(urlPath)
    );

    if (!isInference) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Endpoint not found', path: urlPath }));
      return;
    }

    try {
      const rawBody = await readBody(req);
      let body: any = {};
      try { body = rawBody ? JSON.parse(rawBody) : {}; } catch {}

      // Routing resolution
      const headerProfile = (req.headers['x-asx-profile'] as string) || (req.headers['x-profile'] as string);
      const requestedModel = body.model || '';
      const route = parseModelRoute(requestedModel, headerProfile);

      // Determine target account
      const stored = listAccounts();
      const targetAccount = route.accountName
        || opts.defaultProfile
        || stored.find((a) => a.name === 'personal.codex')?.name
        || getActive('codex')
        || getActive('claude')
        || stored[0]?.name
        || 'default';
      const cred = await defaultTokenManager.getCredential(targetAccount);

      if (!cred) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: `No active credential found for account '${targetAccount}'. Run: asx login <provider> --vault`,
        }));
        return;
      }

      // Rewrite model to realModel in payload
      body.model = route.realModel;

      const sourceProvider = detectSourceProvider(urlPath, req);
      const targetProvider = cred.provider.toLowerCase();

      const agent = pickAgent(sourceProvider);
      const backend = pickBackend(targetProvider);

      if (!agent || !backend) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Adapter resolution failed: agent=${sourceProvider}, backend=${targetProvider}` }));
        return;
      }

      const common = agent.parseRequest(urlPath, body);
      const up = backend.buildRequest(common, cred.token);

      dlog(`[gateway:${reqId}] dispatching ${targetAccount} (${sourceProvider} -> ${targetProvider}, model: ${common.model})`);

      const upstreamRes = await fetch(up.url, {
        method: 'POST',
        headers: up.headers,
        body: up.body,
      });

      // Record basic usage stats
      defaultStatsManager.recordUsage(targetAccount, targetProvider, 100, 50);

      const ctx: StreamCtx = {
        id: 'chatcmpl-asx-' + reqId,
        created: Math.floor(Date.now() / 1000),
        model: common.model,
        first: true,
        toolNamespaces: common.toolNamespaces,
      };

      if (common.stream && upstreamRes.body) {
        res.writeHead(200, agent.streamHeaders());
        const reader = upstreamRes.body.getReader();
        const decoder = new TextDecoder();

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          res.write(chunk);
        }
        res.end();
      } else {
        const text = await upstreamRes.text();
        res.writeHead(upstreamRes.status, { 'Content-Type': 'application/json' });
        res.end(text);
      }
    } catch (err: any) {
      dlog(`[gateway:${reqId}] internal error: ${err?.message || err}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Gateway Internal Error', message: err?.message || String(err) }));
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const url = `http://${host}:${port}`;
      resolve({
        port,
        url,
        server,
        stop: async () => {
          return new Promise<void>((res) => server.close(() => res()));
        },
      });
    });
  });
}

export async function isGatewayRunning(port = Number(process.env.ASX_GATEWAY_PORT) || 8080): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) });
    if (res.ok) {
      const data = await res.json();
      return data.status === 'ok';
    }
    return false;
  } catch {
    return false;
  }
}


