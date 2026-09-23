import http from 'node:http';
import { randomUUID } from 'node:crypto';

import { pickAgent, pickBackend } from '../proxy/adapters/index.js';
import {
  estimateAnthropicInputTokens,
  fetchUpstreamWithRetry,
  forEachUpstreamEvent,
  toolAccumulator,
} from '../proxy/server.js';
import { wireFamilyForPath, wireFamilyForProvider, sameWireFamily, providerServesFamily } from '../proxy/wire-family.js';
import { rewritePassthrough, pipeUpstreamResponse } from '../proxy/passthrough.js';
import { agyOAuthFromCred } from '../proxy/agy-codeassist.js';
import { CODEX_URL, codexAuthFromCred } from '../proxy/adapters/codex.js';
import { prewarmProviderOrigins } from '../proxy/http-transport.js';
import type { CommonUsage, StreamCtx } from '../proxy/types.js';
import { mergeUsage, newUsageAcc } from '../proxy/usage-events.js';
import { defaultTokenManager } from './token-manager.js';
import { claudeAccountCooledUntil, noteClaudeRateLimit } from './claude-ratelimit.js';
import { defaultStatsManager, type GatewayStatsManager } from './stats.js';
import { buildVirtualModels, parseModelRoute, refreshAndBuildVirtualModels, sortVirtualModelsByLabel, visibleVirtualModels } from './models.js';
import { getActive, listAccounts } from '../storage/account-store.js';
import { dlog } from '../utils/log.js';
import { buildUsageRows } from './usage.js';
import { defaultUsageQuotaCache, isCachedUsageRequest } from './quota-cache.js';
import { getAdapter, normalizeProvider } from '../providers/index.js';
import { groupModelsByRealId } from './dashboard-models.js';
import { tryServeDashboard } from './dashboard-static.js';
import {
  FAMILY_LABELS,
  loadRoutePriority,
  preferProvider,
  saveRoutePriority,
} from './route-priority.js';
import { devinRpcMethod, handleDevinRpc, isDevinRpcPath } from './devin-rpc.js';
export { tryServeDashboard } from './dashboard-static.js';

export interface GatewayCredential {
  token: string;
  provider: string;
}

export interface GatewayServerOptions {
  port?: number;
  host?: string;
  defaultProfile?: string;
  getCredential?: (accountName: string) => Promise<GatewayCredential | null>;
  /** Stats backend override (tests). Defaults to the shared sqlite manager. */
  stats?: GatewayStatsManager;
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

async function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export function detectSourceProvider(urlPath: string, req: { headers: http.IncomingHttpHeaders }): string {
  if (urlPath.includes('/messages')) return 'claude';
  if (urlPath.includes('/responses')) return 'codex';
  if (/generatecontent/i.test(urlPath)) return 'gemini'; // :generateContent / :streamGenerateContent
  if (urlPath.includes('/chat/completions') || urlPath.includes('/completions')) {
    const ua = String(req.headers['user-agent'] || '');
    if (/\bcodex\b/i.test(ua)) return 'codex';
    return 'grok';
  }
  return 'codex';
}

// Credential lookup honoring the test-injected getCredential; forceRefresh only
// reaches the real token manager (an injected callback decides its own policy).
function getGatewayCredential(opts: GatewayServerOptions, accountName: string, forceRefresh = false): Promise<GatewayCredential | null> {
  return opts.getCredential
    ? opts.getCredential(accountName)
    : defaultTokenManager.getCredential(accountName, forceRefresh);
}

// Account + credential resolution shared by inference and count_tokens (which needs
// the backend family to decide between upstream passthrough and local estimate).
export async function resolveTarget(
  opts: GatewayServerOptions,
  requestedModel: string,
  headerProfile?: string,
): Promise<{ route: ReturnType<typeof parseModelRoute>; targetAccount: string; cred: GatewayCredential | null }> {
  const route = parseModelRoute(requestedModel, headerProfile);
  const stored = listAccounts();
  let targetAccount = route.accountName
    || opts.defaultProfile
    || stored.find((a) => a.name === 'personal.codex')?.name
    || getActive('codex')
    || getActive('claude')
    || stored[0]?.name
    || 'default';
  let cred = await getGatewayCredential(opts, targetAccount);
  // Unified rate-limit cooldown (L2): when the routed claude account is cooled,
  // hand the request to another enabled claude account rather than retrying a
  // credential the API just rejected.
  if (cred && wireFamilyForProvider(cred.provider) === 'messages' && claudeAccountCooledUntil(targetAccount)) {
    const alt = stored.find((a) => a.name !== targetAccount
      && wireFamilyForProvider(a.provider) === 'messages'
      && !claudeAccountCooledUntil(a.name));
    if (alt) {
      const altCred = await getGatewayCredential(opts, alt.name);
      if (altCred) {
        dlog(`[asx-gateway] claude account ${targetAccount} is rate-limit cooled — failing over to ${alt.name}`);
        targetAccount = alt.name;
        cred = altCred;
      }
    }
  }
  return { route, targetAccount, cred };
}


export async function startGatewayServer(opts: GatewayServerOptions = {}): Promise<GatewayHandle> {
  const port = opts.port ?? (Number(process.env.ASX_GATEWAY_PORT) || 8080);
  const host = opts.host || '127.0.0.1';
  const stats = opts.stats ?? defaultStatsManager;
  const activeReqs = new Map<http.ServerResponse, { account: string; provider: string }>();
  // Latest terminal result per account — drives the menubar's per-bar error flash.
  const accountResults = new Map<string, { at: number; status: 'ok' | 'error' | 'cancelled'; httpStatus: number; provider: string | null }>();
  const activity = {
    activeRequests: 0,
    lastResult: null as { at: number; status: 'ok' | 'error' | 'cancelled'; httpStatus: number; provider: string | null } | null,
  };
  const trackInference = (res: http.ServerResponse) => {
    activity.activeRequests++;
    let finished = false;
    let failureStatus = 0;
    let account: string | null = null;
    let provider: string | null = null;
    const finish = (cancelled = false) => {
      if (finished) return;
      finished = true;
      activity.activeRequests--;
      activeReqs.delete(res);
      const httpStatus = failureStatus || res.statusCode;
      const result = {
        at: Date.now(), httpStatus, provider,
        status: (cancelled ? 'cancelled' : httpStatus >= 400 ? 'error' : 'ok') as 'ok' | 'error' | 'cancelled',
      };
      activity.lastResult = result;
      if (account) accountResults.set(account, { ...result });
    };
    res.once('close', () => { if (!res.writableFinished) finish(true); });
    return {
      finish,
      fail: (status = 500) => { failureStatus = status >= 400 ? status : 500; },
      // A null provider records the account for the terminal result without
      // marking it active (used for pre-dispatch credential failures).
      setRequester: (accountName: string, value: string | null) => {
        if (finished) return;
        account = accountName;
        provider = value == null ? null : normalizeProvider(value) ?? value.toLowerCase();
        if (provider) activeReqs.set(res, { account, provider });
      },
    };
  };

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
      const activeList = [...activeReqs.values()];
      res.end(JSON.stringify({
        status: 'ok', service: 'asx-gateway', port,
        activity: {
          ...activity,
          providers: [...new Set(activeList.map((v) => v.provider))].sort(),
          activeAccounts: [...new Map(activeList.map((v) => [v.account, v.provider])).entries()]
            .map(([account, provider]) => ({ account, provider }))
            .sort((a, b) => a.account.localeCompare(b.account)),
          accountResults: Object.fromEntries(accountResults),
        },
      }));
      return;
    }

    // 2. Web Dashboard UI (React SPA under /dashboard)
    if ((req.method === 'GET' || req.method === 'HEAD') && tryServeDashboard(req, res, urlPath)) {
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
      const rows = stats.getAll();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
      return;
    }

    // Per-request token history for the future stats page. Read-only rollups
    // over the sqlite request log: totals, per-account/model splits, daily
    // series (?days=, ?account=, ?provider=, ?model=).
    if (req.method === 'GET' && urlPath === '/api/stats/summary') {
      const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
      const filter = {
        ...(q.get('account') ? { account: q.get('account') as string } : {}),
        ...(q.get('provider') ? { provider: q.get('provider') as string } : {}),
        ...(q.get('model') ? { model: q.get('model') as string } : {}),
      };
      const summary = stats.getSummary(Number(q.get('days')) || 7, filter);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(summary));
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/stats/requests') {
      const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
      const filter = {
        ...(q.get('account') ? { account: q.get('account') as string } : {}),
        ...(q.get('provider') ? { provider: q.get('provider') as string } : {}),
        ...(q.get('model') ? { model: q.get('model') as string } : {}),
        ...(q.get('status') ? { status: q.get('status') as string } : {}),
      };
      const rows = stats.getRecent(Number(q.get('limit')) || 50, filter);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/usage') {
      const accounts = await defaultTokenManager.listAllAccounts();
      // The menubar icon polls with cached=1. Provider usage refresh stays on the dashboard poll.
      const cachedOnly = isCachedUsageRequest(req.url);
      if (!cachedOnly) {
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
          if (quotas.length) stats.setQuotas(a.accountName, a.provider, quotas);
          else stats.clearQuotas(a.accountName); // no credential → don't serve stale windows
        }));
      }
      const rows = buildUsageRows(accounts, stats.getAll());
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'x-usage-refresh-in': String(defaultUsageQuotaCache.nextRefreshIn()),
      });
      res.end(JSON.stringify(rows));
      return;
    }

    // Quota snapshot history (one row per window per refresh). Powers
    // `asx usage history|chart`; also usable by dashboard/menubar later.
    if (req.method === 'GET' && urlPath === '/api/usage/history') {
      const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
      const ts = (k: string): number | undefined => {
        const v = q.get(k);
        if (v == null) return undefined;
        const n = Number(v);
        if (Number.isFinite(n)) return n;
        const t = Date.parse(v);
        return Number.isNaN(t) ? undefined : t;
      };
      const rows = stats.getUsageHistory({
        ...(q.get('account') ? { account: q.get('account') as string } : {}),
        ...(q.get('provider') ? { provider: q.get('provider') as string } : {}),
        ...(q.get('window') ? { label: q.get('window') as string } : {}),
        ...(ts('from') != null ? { sinceMs: ts('from') } : {}),
        ...(ts('to') != null ? { untilMs: ts('to') } : {}),
        ...(q.get('limit') ? { limit: Number(q.get('limit')) || 0 } : {}),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
      return;
    }

    // `asx usage` 5-minute text cache and CLI-fetched quota snapshots. The
    // gateway is the only writer of stats.sqlite while it runs (see
    // src/usage-store.ts), so host CLIs read and write these through here.
    if (req.method === 'GET' && urlPath === '/api/usage/cache') {
      const account = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('account') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(account ? stats.getUsageText(account) ?? null : null));
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/usage/snapshot') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const account = String(body.account || '');
        const provider = String(body.provider || '');
        if (!account) throw new Error('account required');
        const now = Number.isFinite(body.ts) ? Number(body.ts) : Date.now();
        if (Array.isArray(body.quotas) && body.quotas.length) stats.recordUsageSnapshot(account, provider, body.quotas, now);
        if (typeof body.text === 'string' && body.text) stats.setUsageText(account, provider, body.text, now);
        res.writeHead(204);
        res.end();
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'invalid snapshot' }));
      }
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
      const force = (req.url || '').includes('refresh=1');
      if (!force) void refreshAndBuildVirtualModels();
      const virtualModels = sortVirtualModelsByLabel(
        force ? await refreshAndBuildVirtualModels() : buildVirtualModels(),
      );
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
      const virtualModels = sortVirtualModelsByLabel(visibleVirtualModels(await refreshAndBuildVirtualModels()));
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

    if (req.method === 'POST' && isDevinRpcPath(urlPath)) {
      let requestActivity: ReturnType<typeof trackInference> | undefined;
      let clientClosed = false;
      res.on('close', () => {
        if (!res.writableEnded) clientClosed = true;
      });
      try {
        if (devinRpcMethod(urlPath) === 'GetChatMessage') requestActivity = trackInference(res);
        const raw = await readRawBody(req);
        await handleDevinRpc({
          req,
          res,
          raw,
          urlPath,
          reqId,
          isCancelled: () => clientClosed,
          onError: requestActivity?.fail,
          resolveTarget: async (model, header) => {
            const target = await resolveTarget(opts, model, header);
            if (target.cred) requestActivity?.setRequester(target.targetAccount, target.cred.provider);
            return target;
          },
          listVirtualIds: async () => sortVirtualModelsByLabel(visibleVirtualModels(await refreshAndBuildVirtualModels())).map((m) => m.id),
        });
      } catch (err: any) {
        requestActivity?.fail();
        dlog(`[gateway:${reqId}] devin-rpc error: ${err?.message || err}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Devin RPC error', message: err?.message || String(err) }));
        } else {
          try { res.end(); } catch {}
        }
      } finally {
        requestActivity?.finish(clientClosed);
      }
      return;
    }

    // Codex CLI remote compaction posts /v1/responses/compact — it's not a chat
    // request, so it must not fall into isInference (COMMON transcode) or the
    // 404. Forward verbatim to the codex backend's compact endpoint.
    const isCompact = req.method === 'POST' && /\/(v1\/)?responses\/compact\/?$/.test(urlPath);
    if (isCompact) {
      const rawBody = await readBody(req);
      let bodyObj: any = {};
      try { bodyObj = rawBody ? JSON.parse(rawBody) : {}; } catch {}
      const headerProfile = (req.headers['x-asx-profile'] as string) || (req.headers['x-profile'] as string);
      const { cred } = await resolveTarget(opts, bodyObj.model || '', headerProfile);
      if (cred && cred.provider.toLowerCase() === 'codex') {
        const { token, account } = codexAuthFromCred(cred.token);
        const fwd: Record<string, string> = {
          Authorization: `Bearer ${token}`,
          'OpenAI-Beta': 'responses=experimental',
          originator: String(req.headers['originator'] || 'codex_cli_rs'),
          'content-type': 'application/json',
          accept: String(req.headers['accept'] || 'text/event-stream'),
        };
        if (account) fwd['chatgpt-account-id'] = account;
        for (const h of ['session_id', 'conversation_id', 'x-codex-turn-state', 'x-codex-beta-features', 'version', 'x-client-request-id'] as const) {
          const v = req.headers[h];
          if (typeof v === 'string' && v) fwd[h] = v;
        }
        try {
          const upstreamRes = await fetch(`${CODEX_URL}/compact`, { method: 'POST', headers: fwd, body: rawBody });
          res.writeHead(upstreamRes.status, { 'Content-Type': upstreamRes.headers.get('content-type') || 'application/json' });
          res.end(Buffer.from(await upstreamRes.arrayBuffer()));
        } catch (e: any) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'compact upstream failed', message: e?.message || String(e) }));
        }
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'compact not supported for this backend' }));
      return;
    }

    const isCountTokens = req.method === 'POST' && /\/(v1\/)?messages\/count_tokens\/?$/.test(urlPath);
    if (isCountTokens) {
      const rawBody = await readBody(req);
      let bodyObj: any = {};
      try { bodyObj = rawBody ? JSON.parse(rawBody) : {}; } catch {}
      const headerProfile = (req.headers['x-asx-profile'] as string) || (req.headers['x-profile'] as string);
      const { route, targetAccount, cred } = await resolveTarget(opts, bodyObj.model || '', headerProfile);
      // Claude-family backend answers count_tokens for real on the same wire.
      if (cred && wireFamilyForProvider(cred.provider) === 'messages') {
        const buildCountReq = (token: string) => rewritePassthrough(cred.provider, {
          path: urlPath, body: bodyObj, cred: token, model: route.realModel,
          agentHeaders: req.headers,
        });
        const up = buildCountReq(cred.token);
        if (up) {
          try {
            const { res: upstreamRes } = await fetchUpstreamWithRetry(up, pickBackend(cred.provider.toLowerCase()) ?? undefined, {
              // L1: a 401 can be a stale OAuth token — force-refresh and retry once.
              onAuthRefresh: async () => {
                const fresh = await getGatewayCredential(opts, targetAccount, true).catch(() => null);
                return fresh ? buildCountReq(fresh.token) : null;
              },
            });
            noteClaudeRateLimit(targetAccount, upstreamRes.status, upstreamRes.headers);
            if (upstreamRes.ok) {
              dlog(`[gateway:${reqId}] count_tokens -> upstream passthrough ${upstreamRes.status}`);
              await pipeUpstreamResponse(upstreamRes, res, () => false);
              return;
            }
            try { await upstreamRes.body?.cancel(); } catch {}
          } catch (e: any) {
            dlog(`[gateway:${reqId}] count_tokens passthrough failed: ${e?.message || e} — local estimate`);
          }
        }
      }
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

    const requestActivity = trackInference(res);
    let clientClosed = false;
    res.on('close', () => {
      if (!res.writableEnded) clientClosed = true;
    });

    try {
      const rawBody = await readBody(req);
      let body: any = {};
      try { body = rawBody ? JSON.parse(rawBody) : {}; } catch {}

      const headerProfile = (req.headers['x-asx-profile'] as string) || (req.headers['x-profile'] as string);
      // agy/gemini carries the model in the URL path, not body.model.
      const pathModel = decodeURIComponent(urlPath.match(/\/models\/([^/:]+)/)?.[1] || '');
      const requestedModel = body.model || pathModel;
      const { route, targetAccount, cred } = await resolveTarget(opts, requestedModel, headerProfile);

      if (!cred) {
        requestActivity.setRequester(targetAccount, null);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: `No active credential found for account '${targetAccount}'. Run: asx login <provider>`,
        }));
        return;
      }

      body.model = route.realModel;

      const sourceProvider = detectSourceProvider(urlPath, req);
      const targetProvider = cred.provider.toLowerCase();
      requestActivity.setRequester(targetAccount, targetProvider);

      // Same wire family on both ends → rewrite auth/model and pipe bytes through;
      // COMMON transcode runs only when the families differ.
      const sourceFamily = wireFamilyForPath(urlPath) ?? wireFamilyForProvider(sourceProvider);
      const targetFamily = wireFamilyForProvider(targetProvider);
      const reqStartedAt = Date.now();
      const finishRequest = (
        usage: CommonUsage,
        status: 'ok' | 'upstream_error' | 'client_cancelled' | 'error',
        extra?: { httpStatus?: number; stream?: boolean; error?: string },
      ) => {
        if (status === 'error' || status === 'upstream_error') requestActivity.fail(extra?.httpStatus);
        stats.recordRequest({
          account: targetAccount, provider: targetProvider, model: route.realModel,
          source: sourceProvider, stream: extra?.stream, status,
          httpStatus: extra?.httpStatus, durationMs: Date.now() - reqStartedAt,
          input: usage.input, output: usage.output, cached: usage.cached, reasoning: usage.reasoning,
          error: extra?.error,
        });
      };
      // The wire family actually used upstream: normally the shared family,
      // or the source family when the provider serves it as a secondary
      // surface (e.g. grok's /v1/responses for server-side web_search).
      const passthroughFamily = sameWireFamily(sourceFamily, targetFamily)
        ? sourceFamily
        : providerServesFamily(targetProvider, sourceFamily) ? sourceFamily : undefined;
      if (passthroughFamily) {
        const buildPassthrough = (token: string) => rewritePassthrough(targetProvider, {
          path: urlPath, body, cred: token, model: route.realModel,
          agentHeaders: req.headers,
        });
        const up = buildPassthrough(cred.token);
        if (up) {
          dlog(`[gateway:${reqId}] passthrough ${targetAccount} (${sourceFamily}, model: ${route.realModel})`);
          const { res: upstreamRes, errText } = await fetchUpstreamWithRetry(up, pickBackend(targetProvider) ?? undefined, {
            // L1: a claude-family 401 can be a stale OAuth token — force-refresh
            // the account credential once and retry with a rebuilt request.
            onAuthRefresh: (targetFamily === 'messages' || (targetFamily === 'generateContent' && agyOAuthFromCred(cred.token)))
              ? async () => {
                  const fresh = await getGatewayCredential(opts, targetAccount, true).catch(() => null);
                  return fresh ? buildPassthrough(fresh.token) : null;
                }
              : undefined,
          });
          if (targetFamily === 'messages') noteClaudeRateLimit(targetAccount, upstreamRes.status, upstreamRes.headers);
          dlog(`[gateway:${reqId}] upstream ${up.url} -> ${upstreamRes.status}`);
          const transient = upstreamRes.status === 429 || (upstreamRes.status >= 500 && upstreamRes.status <= 504);
          if (upstreamRes.ok && errText == null) {
            let usage = newUsageAcc();
            await pipeUpstreamResponse(upstreamRes, res, () => clientClosed, {
              family: passthroughFamily,
              onUsage: (u) => { usage = mergeUsage(usage, u); },
              onError: () => requestActivity.fail(),
              unwrapDataKey: up.unwrapDataKey,
            });
            finishRequest(usage, clientClosed ? 'client_cancelled' : 'ok', {
              httpStatus: upstreamRes.status, stream: body?.stream !== false,
            });
            return;
          }
          try { await upstreamRes.body?.cancel(); } catch {}
          if (transient) {
            dlog(`[gateway:${reqId}] passthrough ${upstreamRes.status} — COMMON fallback`);
          } else {
            finishRequest(newUsageAcc(), 'upstream_error', {
              httpStatus: upstreamRes.status, stream: body?.stream !== false, error: (errText || '').slice(0, 300),
            });
            res.writeHead(upstreamRes.status, { 'Content-Type': 'application/json' });
            res.end(errText || JSON.stringify({ error: `upstream ${upstreamRes.status}` }));
            return;
          }
        } else {
          dlog(`[gateway:${reqId}] passthrough unavailable — COMMON fallback`);
        }
      }

      const agent = pickAgent(sourceProvider);
      const backend = pickBackend(targetProvider);

      if (!agent || !backend) {
        const status = backend ? 500 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: backend
            ? `Adapter resolution failed: agent=${sourceProvider}, backend=${targetProvider}`
            : `Provider '${targetProvider}' is not a routable inference backend`,
        }));
        return;
      }

      const common = agent.parseRequest(urlPath, body);
      common.sourceFamily = sourceFamily;
      const up = backend.buildRequest(common, cred.token);

      dlog(`[gateway:${reqId}] dispatching ${targetAccount} (${sourceProvider} -> ${targetProvider}, model: ${common.model})`);

      const { res: upstreamRes, errText } = await fetchUpstreamWithRetry(up, backend, {
        // L1: claude-family OAuth — one force-refresh + rebuild on a 401.
        // agy OAuth gets the same treatment (expired access token → refresh → retry).
        onAuthRefresh: (targetFamily === 'messages' || (targetFamily === 'generateContent' && agyOAuthFromCred(cred.token)))
          ? async () => {
              const fresh = await getGatewayCredential(opts, targetAccount, true).catch(() => null);
              return fresh ? backend.buildRequest(common, fresh.token) : null;
            }
          : undefined,
      });
      if (targetFamily === 'messages') noteClaudeRateLimit(targetAccount, upstreamRes.status, upstreamRes.headers);

      const ctx: StreamCtx = {
        id: 'chatcmpl-asx-' + reqId,
        created: Math.floor(Date.now() / 1000),
        model: common.model,
        first: true,
        toolNamespaces: common.toolNamespaces,
        customTools: new Set((common.tools || []).filter((t) => t.native?.kind === 'codex_custom').map((t) => t.name)),
      };

      if (!upstreamRes.ok || errText != null) {
        const detail = (errText ?? '').slice(0, 300);
        finishRequest(newUsageAcc(), 'upstream_error', { httpStatus: upstreamRes.status, stream: common.stream, error: detail });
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
        let sawError = false;
        let lastError = '';
        let terminated = false;
        let usage = newUsageAcc();
        const tools = toolAccumulator(common.tools);
        // Honor downstream socket backpressure so a slow/stalled client pauses
        // upstream reads instead of the gateway buffering the whole stream.
        // Also resolve on close/error — a dead client must not wedge the loop.
        const writeChunk = (data: string | Buffer) => {
          if (res.write(data)) return;
          return new Promise<void>((resolve) => {
            const done = () => { res.off('drain', done); res.off('close', done); res.off('error', done); resolve(); };
            res.once('drain', done); res.once('close', done); res.once('error', done);
          });
        };
        const flush = async () => { for (const t of tools.list()) await writeChunk(agent.formatStreamChunk(t, ctx)); tools.clear(); };
        try {
          await forEachUpstreamEvent(upstreamRes.body, backend, async (ev) => {
            if (ev.type === 'error') { requestActivity.fail(); sawError = true; lastError = ev.message || ''; }
            if (ev.type === 'usage') { usage = mergeUsage(usage, ev.usage); return; }
            if (ev.type === 'tool_call_delta') { tools.push(ev); return; }
            if (ev.type === 'done' || ev.type === 'error') {
              // One terminal frame ends the agent stream — upstreams that emit an
              // error followed by done must not double the finish/[DONE] frames.
              if (terminated) return;
              terminated = true;
              await flush();
              sawDone = true;
            }
            await writeChunk(agent.formatStreamChunk(ev, ctx));
          }, { isCancelled: () => clientClosed });
          await flush();
          if (!sawDone && !clientClosed) {
            await writeChunk(agent.formatStreamChunk({ type: 'text', text: '\n[asx-gateway] upstream stream ended unexpectedly' }, ctx));
            await writeChunk(agent.formatStreamChunk({ type: 'done' }, ctx));
          }
        } catch (streamErr: any) {
          requestActivity.fail();
          sawError = true;
          if (!clientClosed) {
            try {
              await flush();
              await writeChunk(agent.formatStreamChunk({ type: 'text', text: `\n[asx-gateway] stream interrupted: ${streamErr?.message || 'connection lost'}` }, ctx));
              await writeChunk(agent.formatStreamChunk({ type: 'done' }, ctx));
            } catch {}
          }
        } finally {
          try { await upstreamRes.body?.cancel(); } catch {}
          if (clientClosed) { try { backend.abortRequest?.(up); } catch {} }
          try { res.end(); } catch {}
          finishRequest(usage, clientClosed ? 'client_cancelled' : sawError ? 'error' : sawDone ? 'ok' : 'error', {
            httpStatus: upstreamRes.status, stream: true, error: lastError || undefined,
          });
        }
      } else {
        let text = '';
        let finishReason: string | undefined;
        let sawError = false;
        let lastError = '';
        let usage = newUsageAcc();
        const tools = toolAccumulator(common.tools);
        try {
          await forEachUpstreamEvent(upstreamRes.body, backend, (ev) => {
            if (ev.type === 'error') { requestActivity.fail(); sawError = true; lastError = ev.message || ''; }
            if (ev.type === 'usage') { usage = mergeUsage(usage, ev.usage); return; }
            if (ev.type === 'text') text += ev.text;
            else if (ev.type === 'error') text += ev.message;
            else if (ev.type === 'tool_call_delta') tools.push(ev);
            else if (ev.type === 'done') finishReason = ev.finishReason;
          }, { isCancelled: () => clientClosed });
        } catch (streamErr: any) {
          requestActivity.fail();
          sawError = true;
          if (!clientClosed) text += `\n[asx-gateway] stream interrupted: ${streamErr?.message || 'connection lost'}`;
        } finally {
          try { await upstreamRes.body?.cancel(); } catch {}
          if (clientClosed) { try { backend.abortRequest?.(up); } catch {} }
          finishRequest(usage, clientClosed ? 'client_cancelled' : sawError ? 'error' : 'ok', {
            httpStatus: upstreamRes.status, stream: false, error: lastError || undefined,
          });
        }
        const toolCalls = tools.list().map((t) => ({ id: t.id, name: t.name, arguments: t.arguments }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(agent.formatResponse({ text, toolCalls, finishReason }, common)));
      }
    } catch (err: any) {
      requestActivity.fail();
      dlog(`[gateway:${reqId}] internal error: ${err?.message || err}`);
      if (clientClosed) return;
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Gateway Internal Error', message: err?.message || String(err) }));
      } else {
        try { res.end(); } catch {}
      }
    } finally {
      requestActivity.finish(clientClosed);
    }
  });

  // Keep harness sockets alive between turns — Node's 5s default closes them,
  // so a harness reconnects on every new request. headersTimeout must stay
  // above keepAliveTimeout.
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 80_000;

  // Warm provider connections (TCP+TLS+h2) before the first request arrives.
  try {
    const providers = listAccounts().map((a) => a.provider);
    prewarmProviderOrigins(providers);
    // Cursor's agent RPC uses its own pooled http2 session, not the dispatcher.
    if (providers.some((p) => p.toLowerCase() === 'cursor')) {
      const { acquireH2Session, cursorAgentBaseUrl } = await import('../proxy/adapters/cursor-proto.js');
      try { acquireH2Session(new URL(cursorAgentBaseUrl()).origin); } catch {}
    }
  } catch { /* prewarm is best-effort */ }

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
