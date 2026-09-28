// Web admin page API (/api/admin/*, admin scope): per-key / per-endpoint usage
// from the request log, and inbound API key management in gateway.json.
import type http from 'node:http';
import type { GatewayStatsManager } from './stats.js';
import type { StatsFilter } from './request-log.js';
import { createApiKey, deleteApiKey, listKeyViews, updateApiKey, type KeyScope } from './gateway-config.js';

async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const scopeOf = (v: unknown): KeyScope => (v === 'inference' ? 'inference' : 'admin');

function filterFrom(q: URLSearchParams): StatsFilter {
  const f: StatsFilter = {};
  for (const k of ['account', 'provider', 'model', 'status', 'endpoint'] as const) {
    const v = q.get(k);
    if (v) f[k] = v;
  }
  if (q.has('keyId')) f.keyId = q.get('keyId') || '';
  return f;
}

/** Handles /api/admin/*; returns false for other paths. */
export async function handleAdminApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlPath: string,
  stats: GatewayStatsManager,
): Promise<boolean> {
  if (!urlPath.startsWith('/api/admin/')) return false;
  const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;

  if (req.method === 'GET' && urlPath === '/api/admin/overview') {
    const days = Math.max(1, Math.min(90, Number(q.get('days')) || 30));
    // Whole UTC days, so totals match the chart's day slots.
    const now = new Date();
    const since = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (days - 1) * 86400_000;
    const f = filterFrom(q);
    const keys = listKeyViews();
    const byKey = stats.getByKey(since, f);
    // Keys with no traffic still get a row; unknown ids are revoked keys.
    for (const k of keys) if (!byKey.some((r) => r.key === k.id)) byKey.push({ key: k.id, requests: 0, input: 0, output: 0, cached: 0, reasoning: 0, errors: 0, avgMs: null, lastTs: 0 });
    send(res, 200, {
      days,
      totals: stats.getTotals(since, f),
      errors: byKey.reduce((n, r) => n + (r.errors || 0), 0),
      dailyByKey: stats.getDailyByKey(since, f),
      byKey,
      byEndpoint: stats.getByEndpoint(since, f),
      byModel: stats.getByModel(since, f),
      byAccount: stats.getByAccount(since, f),
      bySource: stats.getBySource(since, f),
      keys,
    });
    return true;
  }

  if (req.method === 'GET' && urlPath === '/api/admin/requests') {
    const limit = Math.max(1, Math.min(500, Number(q.get('limit')) || 100));
    send(res, 200, { requests: stats.getRecent(limit, filterFrom(q)) });
    return true;
  }

  if (urlPath === '/api/admin/keys') {
    if (req.method === 'GET') {
      send(res, 200, { keys: listKeyViews() });
      return true;
    }
    if (req.method === 'POST') {
      try {
        const body = await readJson(req);
        send(res, 201, { key: createApiKey(String(body.name || ''), scopeOf(body.scope)) });
      } catch (e: any) {
        send(res, 400, { error: e?.message || String(e) });
      }
      return true;
    }
  }

  const keyPath = urlPath.match(/^\/api\/admin\/keys\/([A-Za-z0-9_-]{1,64})$/);
  if (keyPath && (req.method === 'PATCH' || req.method === 'DELETE')) {
    try {
      if (req.method === 'DELETE') deleteApiKey(keyPath[1]);
      else {
        const body = await readJson(req);
        updateApiKey(keyPath[1], {
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(body.scope ? { scope: scopeOf(body.scope) } : {}),
        });
      }
      send(res, 200, { keys: listKeyViews() });
    } catch (e: any) {
      send(res, /not found/.test(e?.message || '') ? 404 : 400, { error: e?.message || String(e) });
    }
    return true;
  }

  send(res, 404, { error: 'Endpoint not found', path: urlPath });
  return true;
}
