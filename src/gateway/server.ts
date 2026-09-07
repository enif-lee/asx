import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { CommonEvent, StreamCtx } from '../proxy/types.js';
import { pickAgent, pickBackend } from '../proxy/adapters/index.js';
import { defaultTokenManager } from './token-manager.js';
import { defaultStatsManager } from './stats.js';
import { buildVirtualModels, parseModelRoute } from './models.js';
import { getActive } from '../storage/account-store.js';
import { dlog } from '../utils/log.js';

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

export function generateDashboardHtml(port: number): string {
  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>ASX Central Gateway</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          colors: {
            brand: { 500: '#6366f1', 600: '#4f46e5' },
            dark: { 900: '#090a0f', 800: '#12141c', 700: '#1d202d', 600: '#2a2e40' }
          }
        }
      }
    }
  </script>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    .neon-border { box-shadow: 0 0 15px rgba(99, 102, 241, 0.2); }
  </style>
</head>
<body class="bg-dark-900 text-slate-100 min-h-screen flex flex-col antialiased">
  <!-- Top Navigation -->
  <header class="border-b border-dark-700 bg-dark-800/80 backdrop-blur sticky top-0 z-50 px-6 py-3.5 flex items-center justify-between">
    <div class="flex items-center space-x-3">
      <div class="h-8 w-8 rounded-lg bg-gradient-to-tr from-brand-600 to-indigo-400 flex items-center justify-center font-bold text-white shadow-lg shadow-indigo-500/30">
        A
      </div>
      <div>
        <h1 class="text-sm font-semibold tracking-wide text-white">ASX GATEWAY</h1>
        <p class="text-[10px] text-slate-400">Docker Vault &amp; Central Proxy</p>
      </div>
    </div>
    <div class="flex items-center space-x-3">
      <span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
        <span class="h-1.5 w-1.5 rounded-full bg-emerald-400 mr-1.5 animate-pulse"></span>
        Online :${port}
      </span>
      <button onclick="refreshData()" class="text-xs bg-dark-700 hover:bg-dark-600 text-slate-300 px-3 py-1.5 rounded-md border border-dark-600 transition">
        Refresh
      </button>
    </div>
  </header>

  <!-- Main Content -->
  <main class="flex-1 max-w-6xl w-full mx-auto p-6 space-y-6">
    <!-- Stat Cards -->
    <div class="grid grid-cols-1 md:grid-cols-4 gap-4">
      <div class="bg-dark-800 border border-dark-700 rounded-xl p-4">
        <p class="text-xs text-slate-400 uppercase tracking-wider font-medium">Total Requests</p>
        <p id="stat-requests" class="text-2xl font-bold text-white mt-1">0</p>
      </div>
      <div class="bg-dark-800 border border-dark-700 rounded-xl p-4">
        <p class="text-xs text-slate-400 uppercase tracking-wider font-medium">Tokens Processed</p>
        <p id="stat-tokens" class="text-2xl font-bold text-indigo-400 mt-1">0</p>
      </div>
      <div class="bg-dark-800 border border-dark-700 rounded-xl p-4">
        <p class="text-xs text-slate-400 uppercase tracking-wider font-medium">Active Accounts</p>
        <p id="stat-accounts" class="text-2xl font-bold text-emerald-400 mt-1">0</p>
      </div>
      <div class="bg-dark-800 border border-dark-700 rounded-xl p-4">
        <p class="text-xs text-slate-400 uppercase tracking-wider font-medium">Virtual Models</p>
        <p id="stat-models" class="text-2xl font-bold text-purple-400 mt-1">0</p>
      </div>
    </div>

    <!-- Accounts and Usage Grid -->
    <div class="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <!-- Managed Accounts -->
      <div class="lg:col-span-2 bg-dark-800 border border-dark-700 rounded-xl overflow-hidden shadow-sm">
        <div class="px-5 py-4 border-b border-dark-700 flex items-center justify-between">
          <h2 class="text-sm font-semibold text-white">Managed Accounts &amp; Linux Vault</h2>
          <span class="text-xs text-slate-400">Posix Isolated</span>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs text-slate-300">
            <thead class="bg-dark-900/50 text-slate-400 uppercase font-medium text-[10px] tracking-wider border-b border-dark-700">
              <tr>
                <th class="px-5 py-3">Account</th>
                <th class="px-5 py-3">Provider</th>
                <th class="px-5 py-3">Linux Vault User</th>
                <th class="px-5 py-3">Status</th>
                <th class="px-5 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody id="accounts-tbody" class="divide-y divide-dark-700">
              <tr><td colspan="5" class="px-5 py-8 text-center text-slate-500">Loading accounts...</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Quick Launch & Virtual Models -->
      <div class="bg-dark-800 border border-dark-700 rounded-xl p-5 flex flex-col">
        <h2 class="text-sm font-semibold text-white mb-2">Available Virtual Models</h2>
        <p class="text-xs text-slate-400 mb-4">Use these composite model IDs in Cursor, Codex, or Claude:</p>
        <div id="models-list" class="space-y-2 flex-1 overflow-y-auto max-h-[320px] pr-1">
          <p class="text-xs text-slate-500">Loading models...</p>
        </div>
      </div>
    </div>
  </main>

  <footer class="border-t border-dark-700 py-3 text-center text-xs text-slate-500">
    ASX Central Gateway &bull; Single-Flight Token Rotation Guard &bull; Port ${port}
  </footer>

  <script>
    async function refreshData() {
      try {
        const [accRes, statRes, modRes] = await Promise.all([
          fetch('/api/accounts').then(r => r.json()),
          fetch('/api/stats').then(r => r.json()),
          fetch('/v1/models').then(r => r.json())
        ]);

        // Stats summary
        let totalReqs = 0, totalTokens = 0;
        statRes.forEach(s => {
          totalReqs += (s.requestCount || 0);
          totalTokens += (s.totalTokens || 0);
        });
        document.getElementById('stat-requests').innerText = totalReqs.toLocaleString();
        document.getElementById('stat-tokens').innerText = totalTokens.toLocaleString();
        document.getElementById('stat-accounts').innerText = accRes.length;
        document.getElementById('stat-models').innerText = (modRes.data || []).length;

        // Accounts Table
        const tbody = document.getElementById('accounts-tbody');
        tbody.innerHTML = '';
        if (accRes.length === 0) {
          tbody.innerHTML = '<tr><td colspan="5" class="px-5 py-6 text-center text-slate-500">No accounts configured yet. Run asx login &lt;prov&gt; --vault</td></tr>';
        } else {
          accRes.forEach(a => {
            const tr = document.createElement('tr');
            tr.className = 'hover:bg-dark-700/40 transition';
            tr.innerHTML = \`
              <td class="px-5 py-3.5 font-medium text-white">\${a.accountName}</td>
              <td class="px-5 py-3.5"><span class="px-2 py-0.5 rounded bg-dark-700 text-slate-300 font-mono text-[11px]">\${a.provider}</span></td>
              <td class="px-5 py-3.5 text-slate-400 font-mono text-[11px]">/home/\${a.vaultUser}</td>
              <td class="px-5 py-3.5">
                <span class="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium \${a.hasToken ? 'bg-emerald-500/10 text-emerald-400' : 'bg-rose-500/10 text-rose-400'}">
                  \${a.hasToken ? 'Active' : 'No Token'}
                </span>
              </td>
              <td class="px-5 py-3.5 text-right">
                <button onclick="triggerRefresh('\${a.accountName}')" class="text-[11px] text-indigo-400 hover:text-indigo-300 font-medium hover:underline">
                  Refresh
                </button>
              </td>
            \`;
            tbody.appendChild(tr);
          });
        }

        // Models List
        const mlist = document.getElementById('models-list');
        mlist.innerHTML = '';
        (modRes.data || []).slice(0, 15).forEach(m => {
          const div = document.createElement('div');
          div.className = 'p-2 rounded bg-dark-900/60 border border-dark-700 flex items-center justify-between text-xs hover:border-indigo-500/50 transition';
          div.innerHTML = \`
            <span class="font-mono text-indigo-300 truncate mr-2" title="\${m.id}">\${m.id}</span>
            <button onclick="navigator.clipboard.writeText('\${m.id}')" class="text-[10px] bg-dark-700 px-1.5 py-0.5 rounded text-slate-300 hover:bg-dark-600">Copy</button>
          \`;
          mlist.appendChild(div);
        });
      } catch (e) {
        console.error("Dashboard refresh error:", e);
      }
    }

    async function triggerRefresh(name) {
      try {
        const res = await fetch('/api/refresh/' + encodeURIComponent(name), { method: 'POST' });
        const j = await res.json();
        alert(j.ok ? 'Token successfully refreshed!' : 'Refresh failed: ' + (j.error || 'unknown'));
        refreshData();
      } catch (e) {
        alert('Network error: ' + e.message);
      }
    }

    refreshData();
    setInterval(refreshData, 10000);
  </script>
</body>
</html>`;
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
    if (req.method === 'GET' && (urlPath === '/healthz' || urlPath === '/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'asx-gateway', port }));
      return;
    }

    // 2. Web Dashboard UI
    if (req.method === 'GET' && (urlPath === '/dashboard' || urlPath === '/')) {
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
      const targetAccount = route.accountName || opts.defaultProfile || getActive('codex') || getActive('claude') || 'default';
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

let activeGatewayHandle: GatewayHandle | null = null;

export async function ensureGatewayRunning(port = Number(process.env.ASX_GATEWAY_PORT) || 8080): Promise<string> {
  const running = await isGatewayRunning(port);
  if (running) {
    return `http://127.0.0.1:${port}`;
  }

  if (!activeGatewayHandle) {
    activeGatewayHandle = await startGatewayServer({ port, host: '127.0.0.1' });
  }

  return `http://127.0.0.1:${port}`;
}
