import http from 'node:http';
import { randomUUID } from 'node:crypto';

import { pickAgent, pickBackend } from '../proxy/adapters/index.js';
import {
  estimateAnthropicInputTokens,
  fetchUpstreamWithRetry,
  forEachUpstreamEvent,
  toolAccumulator,
} from '../proxy/server.js';
import type { StreamCtx } from '../proxy/types.js';
import { defaultTokenManager } from './token-manager.js';
import { defaultStatsManager } from './stats.js';
import { parseModelRoute, refreshAndBuildVirtualModels, sortVirtualModelsByLabel } from './models.js';
import { getActive, listAccounts } from '../storage/account-store.js';
import { dlog } from '../utils/log.js';
import { buildUsageRows } from './usage.js';
import { defaultUsageQuotaCache } from './quota-cache.js';
import { getAdapter } from '../providers/index.js';
import { generateDashboardHtml } from './dashboard-html.js';
import { groupModelsByRealId } from './dashboard-models.js';
import {
  FAMILY_LABELS,
  loadRoutePriority,
  preferProvider,
  saveRoutePriority,
} from './route-priority.js';
export { generateDashboardHtml };

export interface GatewayCredential {
  token: string;
  provider: string;
}

export interface GatewayServerOptions {
  port?: number;
  host?: string;
  defaultProfile?: string;
  getCredential?: (accountName: string) => Promise<GatewayCredential | null>;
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

export function detectSourceProvider(urlPath: string, req: { headers: http.IncomingHttpHeaders }): string {
  if (urlPath.includes('/messages')) return 'claude';
  if (urlPath.includes('/responses')) return 'codex';
  if (urlPath.includes('/generateContent')) return 'gemini';
  if (urlPath.includes('/chat/completions') || urlPath.includes('/completions')) {
    const ua = String(req.headers['user-agent'] || '');
    if (/\bcodex\b/i.test(ua)) return 'codex';
    return 'grok';
  }
  return 'codex';
}


export async function startGatewayServer(opts: GatewayServerOptions = {}): Promise<GatewayHandle> {
  const port = opts.port ?? (Number(process.env.ASX_GATEWAY_PORT) || 8080);
  const host = opts.host || '127.0.0.1';

  const server = http.createServer(async (req, res) => {
    const reqId = randomUUID().slice(0, 8);
    const urlPath = (req.url || '').split('?')[0];

    // CORS Headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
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
      const force = (req.url || '').includes('refresh=1');
      await Promise.all(accounts.map(async (a) => {
        // Structured quotas when the adapter offers them (real windowStarts
        // for pace shading); otherwise parse getUsage text as before.
        let quotas: import('./types.js').QuotaWindow[] = [];
        try {
          const adapter = getAdapter(a.provider);
          if (adapter.getQuotas) {
            quotas = await defaultUsageQuotaCache.quotaForStructured(
              { accountName: a.accountName, provider: a.provider },
              (acc) => adapter.getQuotas!(acc.accountName),
              force,
            );
          } else {
            quotas = await defaultUsageQuotaCache.quotaFor(
              { accountName: a.accountName, provider: a.provider },
              async (acc) => {
                try {
                  return (await adapter.getUsage?.(acc.accountName)) || '';
                } catch {
                  return '';
                }
              },
              force,
            );
          }
        } catch {
          quotas = [];
        }
        if (quotas.length) defaultStatsManager.setQuotas(a.accountName, a.provider, quotas);
      }));
      const rows = buildUsageRows(accounts, defaultStatsManager.getAll());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
      return;
    }

    // 5. Desktop / Dashboard REST API: Manual Token Refresh
    if (req.method === 'POST' && urlPath.startsWith('/api/refresh/')) {
      const accountName = decodeURIComponent(urlPath.replace('/api/refresh/', ''));
      try {
        defaultUsageQuotaCache.invalidate(accountName);
        const cred = await defaultTokenManager.getCredential(accountName, true);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: !!cred, accountName }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || err }));
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/model-groups') {
      const virtualModels = sortVirtualModelsByLabel(await refreshAndBuildVirtualModels());
      const policy = loadRoutePriority();
      const groups = groupModelsByRealId(virtualModels.map((m) => ({
        id: m.id,
        owned_by: m.accountName,
        real_model: m.realModel,
        display_name: m.displayName,
        provider: m.provider,
      })), policy);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ policy, families: FAMILY_LABELS, groups }));
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/route-priority') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ policy: loadRoutePriority(), families: FAMILY_LABELS }));
      return;
    }

    if (req.method === 'PUT' && urlPath === '/api/route-priority') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const policy = saveRoutePriority(body.policy ?? body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ policy, families: FAMILY_LABELS }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'invalid policy' }));
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/route-priority/prefer') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const modelId = String(body.modelId || '');
        const provider = String(body.provider || '');
        if (!modelId || !provider) throw new Error('modelId and provider required');
        const policy = saveRoutePriority(preferProvider(loadRoutePriority(), modelId, provider));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ policy, families: FAMILY_LABELS }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'invalid prefer' }));
      }
      return;
    }

    // 6. Models API (GET /v1/models or GET /models)
    if (req.method === 'GET' && /\/(v1\/|v1beta\/)?models\/?$/.test(urlPath)) {
      const virtualModels = sortVirtualModelsByLabel(await refreshAndBuildVirtualModels());
      const choices = virtualModels.map((m) => ({ id: m.id, model: m.realModel }));
      const responseData = urlPath.includes('v1beta')
        ? pickAgent('agy')!.formatModels!(choices)
        : req.headers['anthropic-version']
          ? pickAgent('claude')!.formatModels!(choices)
          : {
            object: 'list',
            data: virtualModels.map((m) => ({
              id: m.id,
              object: 'model',
              created: 1700000000,
              owned_by: m.accountName,
              display_name: m.displayName,
              real_model: m.realModel,
              provider: m.provider,
            })),
          };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(responseData));
      return;
    }

    const isCountTokens = req.method === 'POST' && /\/(v1\/)?messages\/count_tokens\/?$/.test(urlPath);
    if (isCountTokens) {
      const rawBody = await readBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: estimateAnthropicInputTokens(rawBody) }));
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

    let clientClosed = false;
    res.on('close', () => {
      if (!res.writableEnded) clientClosed = true;
    });

    try {
      const rawBody = await readBody(req);
      let body: any = {};
      try { body = rawBody ? JSON.parse(rawBody) : {}; } catch {}

      const headerProfile = (req.headers['x-asx-profile'] as string) || (req.headers['x-profile'] as string);
      const requestedModel = body.model || '';
      const route = parseModelRoute(requestedModel, headerProfile);

      const stored = listAccounts();
      const targetAccount = route.accountName
        || opts.defaultProfile
        || stored.find((a) => a.name === 'personal.codex')?.name
        || getActive('codex')
        || getActive('claude')
        || stored[0]?.name
        || 'default';
      const cred = opts.getCredential
        ? await opts.getCredential(targetAccount)
        : await defaultTokenManager.getCredential(targetAccount);

      if (!cred) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: `No active credential found for account '${targetAccount}'. Run: asx login <provider>`,
        }));
        return;
      }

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

      const { res: upstreamRes, errText } = await fetchUpstreamWithRetry(up, backend);
      defaultStatsManager.recordUsage(targetAccount, targetProvider);

      const ctx: StreamCtx = {
        id: 'chatcmpl-asx-' + reqId,
        created: Math.floor(Date.now() / 1000),
        model: common.model,
        first: true,
        toolNamespaces: common.toolNamespaces,
      };

      if (!upstreamRes.ok || errText != null) {
        const detail = (errText ?? '').slice(0, 300);
        const msg = `[asx-gateway] backend ${targetProvider} error ${upstreamRes.status}: ${detail}`;
        if (common.stream) {
          res.writeHead(200, agent.streamHeaders());
          res.write(agent.formatStreamChunk({ type: 'text', text: msg }, ctx));
          res.write(agent.formatStreamChunk({ type: 'done' }, ctx));
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(agent.formatResponse({ text: msg }, common)));
        }
        return;
      }

      if (common.stream) {
        res.writeHead(200, agent.streamHeaders());
        let sawDone = false;
        const tools = toolAccumulator();
        const flush = () => { for (const t of tools.list()) res.write(agent.formatStreamChunk(t, ctx)); tools.clear(); };
        try {
          await forEachUpstreamEvent(upstreamRes.body, backend, (ev) => {
            if (ev.type === 'tool_call_delta') { tools.push(ev); return; }
            if (ev.type === 'done') { flush(); sawDone = true; }
            res.write(agent.formatStreamChunk(ev, ctx));
          }, { isCancelled: () => clientClosed });
          flush();
          if (!sawDone && !clientClosed) {
            res.write(agent.formatStreamChunk({ type: 'text', text: '\n[asx-gateway] upstream stream ended unexpectedly' }, ctx));
            res.write(agent.formatStreamChunk({ type: 'done' }, ctx));
          }
        } catch (streamErr: any) {
          if (!clientClosed) {
            try {
              flush();
              res.write(agent.formatStreamChunk({ type: 'text', text: `\n[asx-gateway] stream interrupted: ${streamErr?.message || 'connection lost'}` }, ctx));
              res.write(agent.formatStreamChunk({ type: 'done' }, ctx));
            } catch {}
          }
        } finally {
          try { await upstreamRes.body?.cancel(); } catch {}
          try { res.end(); } catch {}
        }
      } else {
        let text = '';
        let finishReason: string | undefined;
        const tools = toolAccumulator();
        try {
          await forEachUpstreamEvent(upstreamRes.body, backend, (ev) => {
            if (ev.type === 'text') text += ev.text;
            else if (ev.type === 'tool_call_delta') tools.push(ev);
            else if (ev.type === 'done') finishReason = ev.finishReason;
          }, { isCancelled: () => clientClosed });
        } catch (streamErr: any) {
          if (!clientClosed) text += `\n[asx-gateway] stream interrupted: ${streamErr?.message || 'connection lost'}`;
        } finally {
          try { await upstreamRes.body?.cancel(); } catch {}
        }
        const toolCalls = tools.list().map((t) => ({ id: t.id, name: t.name, arguments: t.arguments }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(agent.formatResponse({ text, toolCalls, finishReason }, common)));
      }
    } catch (err: any) {
      dlog(`[gateway:${reqId}] internal error: ${err?.message || err}`);
      if (clientClosed) return;
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Gateway Internal Error', message: err?.message || String(err) }));
      } else {
        try { res.end(); } catch {}
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const url = `http://${host}:${actualPort}`;
      resolve({
        port: actualPort,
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


