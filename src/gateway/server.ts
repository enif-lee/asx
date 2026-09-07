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
<html lang="en" class="dark h-full">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>ASX Central Gateway</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          colors: {
            brand: { 500: '#6366f1', 600: '#4f46e5' },
            dark: { 950: '#08090d', 900: '#0d0f17', 800: '#151824', 700: '#202436', 600: '#2d334a' }
          }
        }
      }
    }
  </script>
  <style>
    * { box-sizing: border-box; }
    html, body {
      width: 440px;
      height: 540px;
      max-height: 540px;
      margin: 0;
      padding: 0;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, sans-serif;
      user-select: none;
    }
    ::-webkit-scrollbar { width: 4px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: #202436; border-radius: 2px; }
    ::-webkit-scrollbar-thumb:hover { background: #2d334a; }
  </style>
</head>
<body class="bg-dark-950 text-slate-100 flex flex-col justify-between antialiased text-[12px]">
  <!-- Top Bar -->
  <header class="px-3.5 py-2.5 bg-dark-900 border-b border-dark-700 flex items-center justify-between shrink-0">
    <div class="flex items-center space-x-2">
      <div class="h-6 w-6 rounded bg-gradient-to-tr from-brand-600 to-indigo-400 flex items-center justify-center font-bold text-white shadow-sm text-xs">
        ⚡
      </div>
      <div>
        <h1 class="text-sm font-semibold tracking-wide text-white flex items-center gap-1.5">
          ASX Gateway
          <span class="text-[10px] font-mono text-slate-400">:${port}</span>
        </h1>
      </div>
    </div>
    <div class="flex items-center space-x-2">
      <span class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
        <span class="h-1.5 w-1.5 rounded-full bg-emerald-400 mr-1 animate-pulse"></span>
        Online
      </span>
      <button onclick="refreshData()" title="Reload data" class="p-1 text-slate-400 hover:text-white rounded hover:bg-dark-700 transition">
        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
      </button>
    </div>
  </header>

  <!-- Metrics Strip (Compact 1-row) -->
  <div class="px-3 py-1.5 bg-dark-900/60 border-b border-dark-700/80 grid grid-cols-4 gap-2 text-center shrink-0">
    <div class="bg-dark-800/80 rounded px-1.5 py-1 border border-dark-700/50">
      <span class="text-[10px] text-slate-400 block">REQS</span>
      <span id="stat-requests" class="font-bold text-white text-sm">0</span>
    </div>
    <div class="bg-dark-800/80 rounded px-1.5 py-1 border border-dark-700/50">
      <span class="text-[10px] text-slate-400 block">TOKENS</span>
      <span id="stat-tokens" class="font-bold text-indigo-400 text-sm">0</span>
    </div>
    <div class="bg-dark-800/80 rounded px-1.5 py-1 border border-dark-700/50">
      <span class="text-[10px] text-slate-400 block">ACCOUNTS</span>
      <span id="stat-accounts" class="font-bold text-emerald-400 text-sm">0</span>
    </div>
    <div class="bg-dark-800/80 rounded px-1.5 py-1 border border-dark-700/50">
      <span class="text-[10px] text-slate-400 block">MODELS</span>
      <span id="stat-models" class="font-bold text-purple-400 text-sm">0</span>
    </div>
  </div>

  <!-- Tab Switcher -->
  <div class="px-3 pt-2 bg-dark-950 flex space-x-1 border-b border-dark-700 shrink-0">
    <button id="tab-btn-accounts" onclick="switchTab('accounts')" class="px-3 py-1 font-medium text-xs border-b-2 border-brand-500 text-white transition">
      Accounts &amp; Vault
    </button>
    <button id="tab-btn-models" onclick="switchTab('models')" class="px-3 py-1 font-medium text-xs border-b-2 border-transparent text-slate-400 hover:text-slate-200 transition">
      Virtual Models
    </button>
    <button id="tab-btn-usage" onclick="switchTab('usage')" class="px-3 py-1 font-medium text-xs border-b-2 border-transparent text-slate-400 hover:text-slate-200 transition">
      Usage
    </button>
  </div>

  <!-- Tab Content (Fixed Height Scrollable Area) -->
  <div class="flex-1 overflow-y-auto px-3 py-2 space-y-1.5">
    <!-- Accounts View -->
    <div id="tab-accounts" class="space-y-1.5">
      <div id="accounts-list" class="space-y-1.5">
        <div class="p-4 text-center text-slate-500 text-xs">Loading accounts...</div>
      </div>
    </div>

    <!-- Models View -->
    <div id="tab-models" class="hidden space-y-1.5">
      <div class="mb-1.5">
        <input id="model-search" oninput="filterModels()" type="text" placeholder="Search models (e.g. gpt, claude)..." class="w-full bg-dark-800 border border-dark-700 rounded px-2.5 py-1 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-brand-500">
      </div>
      <div id="models-list" class="space-y-1">
        <div class="p-4 text-center text-slate-500 text-xs">Loading virtual models...</div>
      </div>
    </div>

    <!-- Usage View -->
    <div id="tab-usage" class="hidden space-y-1.5">
      <div id="usage-list" class="space-y-1.5">
        <div class="p-4 text-center text-slate-500 text-xs">No usage recorded yet.</div>
      </div>
    </div>
  </div>

  <!-- Bottom Bar -->
  <footer class="px-3.5 py-2 bg-dark-900 border-t border-dark-700 flex items-center justify-between text-[11px] text-slate-500 shrink-0">
    <span class="truncate font-mono">asx &lt;backend&gt; &lt;frontend&gt;</span>
    <span class="text-indigo-400 font-medium">Single-Flight Guard</span>
  </footer>

  <script>
    let cachedModels = [];

    function switchTab(tab) {
      ['accounts', 'models', 'usage'].forEach(t => {
        document.getElementById('tab-' + t).classList.add('hidden');
        document.getElementById('tab-btn-' + t).className = 'px-3 py-1 font-medium text-xs border-b-2 border-transparent text-slate-400 hover:text-slate-200 transition';
      });
      document.getElementById('tab-' + tab).classList.remove('hidden');
      document.getElementById('tab-btn-' + tab).className = 'px-3 py-1 font-medium text-xs border-b-2 border-brand-500 text-white transition';
    }

    async function refreshData() {
      try {
        const [accRes, statRes, modRes] = await Promise.all([
          fetch('/api/accounts').then(r => r.json()),
          fetch('/api/stats').then(r => r.json()),
          fetch('/v1/models').then(r => r.json())
        ]);

        // Stat counters
        let totalReqs = 0, totalTokens = 0;
        statRes.forEach(s => {
          totalReqs += (s.requestCount || 0);
          totalTokens += (s.totalTokens || 0);
        });
        document.getElementById('stat-requests').innerText = totalReqs;
        document.getElementById('stat-tokens').innerText = totalTokens > 1000 ? (totalTokens/1000).toFixed(1) + 'k' : totalTokens;
        document.getElementById('stat-accounts').innerText = accRes.length;
        document.getElementById('stat-models').innerText = (modRes.data || []).length;

        // Accounts
        const accList = document.getElementById('accounts-list');
        accList.innerHTML = '';
        if (accRes.length === 0) {
          accList.innerHTML = '<div class="p-4 text-center text-slate-500 text-xs">No accounts configured. Run asx login &lt;prov&gt; --vault</div>';
        } else {
          accRes.forEach(a => {
            const div = document.createElement('div');
            div.className = 'p-2 rounded-md bg-dark-800 border border-dark-700/70 flex items-center justify-between hover:border-dark-600 transition';
            div.innerHTML = \`
              <div class="flex items-center space-x-2 truncate">
                <span class="px-1.5 py-0.5 rounded bg-dark-700 text-slate-300 font-mono text-[11px] uppercase font-semibold shrink-0">\${a.provider}</span>
                <div class="truncate">
                  <span class="font-medium text-white text-xs block truncate">\${a.accountName}</span>
                  <span class="text-[10px] text-slate-500 font-mono block">vault: \${a.vaultUser}</span>
                </div>
              </div>
              <div class="flex items-center space-x-1.5 shrink-0">
                <span class="inline-block px-1.5 py-0.5 rounded text-[10px] font-medium \${a.hasToken ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' : 'bg-rose-500/10 text-rose-400 border border-rose-500/20'}">
                  \${a.hasToken ? 'Ready' : 'No Token'}
                </span>
                <button onclick="triggerRefresh('\${a.accountName}')" title="Refresh OAuth token" class="px-2 py-0.5 rounded bg-dark-700 text-indigo-400 hover:text-indigo-300 text-[11px] font-medium hover:bg-dark-600 transition">
                  Sync
                </button>
              </div>
            \`;
            accList.appendChild(div);
          });
        }

        // Models
        cachedModels = modRes.data || [];
        renderModels(cachedModels);

        // Usage
        const usageList = document.getElementById('usage-list');
        usageList.innerHTML = '';
        if (statRes.length === 0) {
          usageList.innerHTML = '<div class="p-4 text-center text-slate-500 text-xs">No requests processed yet.</div>';
        } else {
          statRes.forEach(s => {
            const div = document.createElement('div');
            div.className = 'p-2 rounded-md bg-dark-800 border border-dark-700/70 text-xs space-y-1';
            div.innerHTML = \`
              <div class="flex justify-between items-center">
                <span class="font-medium text-white">\${s.accountName}</span>
                <span class="text-slate-400 font-mono text-[11px]">\${s.requestCount} reqs</span>
              </div>
              <div class="flex justify-between text-[11px] text-slate-400 font-mono">
                <span>Prompt: \${s.promptTokens}</span>
                <span>Completion: \${s.completionTokens}</span>
                <span class="text-indigo-400 font-semibold">Total: \${s.totalTokens}</span>
              </div>
            \`;
            usageList.appendChild(div);
          });
        }
      } catch (e) {
        console.error("Dashboard refresh error:", e);
      }
    }

    function renderModels(models) {
      const mlist = document.getElementById('models-list');
      mlist.innerHTML = '';
      if (models.length === 0) {
        mlist.innerHTML = '<div class="p-3 text-center text-slate-500 text-xs">No matching models found.</div>';
        return;
      }
      models.forEach(m => {
        const div = document.createElement('div');
        div.className = 'px-2.5 py-1.5 rounded bg-dark-800/80 border border-dark-700/60 flex items-center justify-between text-xs hover:border-brand-500/40 transition';
        div.innerHTML = \`
          <span class="font-mono text-indigo-300 truncate mr-1.5 text-xs" title="\${m.id}">\${m.id}</span>
          <button onclick="copyModel('\${m.id}', this)" class="text-[10px] bg-dark-700 hover:bg-dark-600 text-slate-300 px-2 py-0.5 rounded transition shrink-0">Copy</button>
        \`;
        mlist.appendChild(div);
      });
    }

    function filterModels() {
      const q = (document.getElementById('model-search').value || '').toLowerCase();
      const filtered = cachedModels.filter(m => m.id.toLowerCase().includes(q));
      renderModels(filtered);
    }

    function copyModel(id, btn) {
      navigator.clipboard.writeText(id);
      const prev = btn.innerText;
      btn.innerText = 'Copied!';
      btn.className = 'text-[10px] bg-emerald-600 text-white px-2 py-0.5 rounded transition shrink-0';
      setTimeout(() => {
        btn.innerText = prev;
        btn.className = 'text-[10px] bg-dark-700 hover:bg-dark-600 text-slate-300 px-2 py-0.5 rounded transition shrink-0';
      }, 1200);
    }

    async function triggerRefresh(name) {
      try {
        const res = await fetch('/api/refresh/' + encodeURIComponent(name), { method: 'POST' });
        const j = await res.json();
        alert(j.ok ? 'Token synced!' : 'Sync failed: ' + (j.error || 'unknown'));
        refreshData();
      } catch (e) {
        alert('Network error: ' + e.message);
      }
    }

    refreshData();
    setInterval(refreshData, 8000);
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
