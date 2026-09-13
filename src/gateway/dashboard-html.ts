export function generateDashboardHtml(port: number): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>ASX Central Gateway</title>
  <style>
    :root {
      --bg: #111111;
      --surface: #1a1a1a;
      --border: #2c2c2c;
      --muted: #8a8a8a;
      --text: #e6e6e6;
      --primary: #3b82f6;
      --primary-strong: #60a5fa;
      --ok: #22c55e;
      --warn: #f59e0b;
      --danger: #ef4444;
      --usage-ok: #4ade80;
      --usage-warn: #fbbf24;
      --usage-danger: #f87171;
      --elapsed: #4d4d4d;
    }
    * { box-sizing: border-box; }
    html, body {
      width: 100%;
      height: 100%;
      margin: 0;
      padding: 0;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, sans-serif;
      user-select: none;
      background: var(--bg);
      color: var(--text);
    }
    ::-webkit-scrollbar { width: 4px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: #3a3a3a; border-radius: 2px; }
    header, footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 14px;
      background: #1a1a1a;
      border-color: #2c2c2c;
      flex-shrink: 0;
    }
    header { border-bottom: 1px solid var(--border); }
    footer { border-top: 1px solid var(--border); font-size: 11px; color: var(--muted); }
    .mark {
      height: 22px; width: 22px; border-radius: 4px;
      background: var(--primary); color: #fff;
      display: flex; align-items: center; justify-content: center;
      font-size: 12px; font-weight: 700;
    }
    h1 { margin: 0; font-size: 13px; font-weight: 600; letter-spacing: 0.02em; }
    .port { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--muted); font-size: 10px; margin-left: 6px; }
    .status {
      display: inline-flex; align-items: center; gap: 6px;
      font-size: 11px; color: var(--ok); border: 1px solid #166534; border-radius: 999px;
      padding: 2px 8px; background: #052e16;
    }
    .status i { width: 6px; height: 6px; border-radius: 50%; background: var(--ok); display: inline-block; }
    .status.off { color: var(--danger); border-color: #7f1d1d; background: #2a0f0f; }
    .status.off i { background: var(--danger); }
    button.icon {
      background: none; border: 0; color: var(--muted); cursor: pointer; padding: 4px;
    }
    button.icon:hover { color: var(--primary-strong); }
    .metrics {
      display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px;
      padding: 6px 12px; background: #161616; border-bottom: 1px solid #2c2c2c;
      text-align: center; flex-shrink: 0;
    }
    .metric { background: #1c1c1c; border: 1px solid #2a2a2a; border-radius: 4px; padding: 4px 2px; }
    .metric span { display: block; font-size: 10px; color: #8a8a8a; }
    .metric strong { font-size: 13px; color: var(--primary-strong); }
    .tabs {
      display: flex; gap: 2px; padding: 8px 12px 0; border-bottom: 1px solid var(--border);
      background: #111; flex-shrink: 0;
    }
    .tabs button {
      background: none; border: 0; border-bottom: 2px solid transparent;
      color: var(--muted); font-size: 12px; padding: 6px 12px; cursor: pointer;
    }
    .tabs button.on { color: var(--primary-strong); border-bottom-color: var(--primary); }
    .body { flex: 1; overflow-y: auto; padding: 8px 12px; }
    .wrap { display: flex; flex-direction: column; height: 100%; }
    .row {
      background: #1a1a1a; border: 1px solid #2a2a2a; border-radius: 5px;
      padding: 8px 10px; margin-bottom: 6px;
    }
    .row-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .name { font-size: 12px; font-weight: 500; color: #f0f0f0; }
    .prov { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; color: #9a9a9a; text-transform: uppercase; }
    .win { margin: 7px 0 2px; }
    .win-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .win-label { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; color: #9a9a9a; }
    .win-pct { font-size: 11px; font-variant-numeric: tabular-nums; }
    .win-reset { font-size: 10px; color: #8a8a8a; margin-top: 4px; }
    .win-reset:empty { display: none; }
    .row-foot { display: flex; justify-content: flex-end; margin-top: 2px; }
    .usage-bar-track {
      height: 3px;
      background: #2e2e2e;
      position: relative;
      margin: 6px 0 5px;
      overflow: visible;
    }
    .usage-bar-elapsed {
      position: absolute; left: 0; top: 0;
      height: 3px;
      width: 0%;
      background: var(--elapsed);
    }
    .usage-bar-fill {
      position: absolute; left: 0; top: 0;
      height: 3px;
      width: 0%;
    }
    .usage-bar-fill.level-ok { background: var(--usage-ok); }
    .usage-bar-fill.level-warn { background: var(--usage-warn); }
    .usage-bar-fill.level-danger { background: var(--usage-danger); }
    .usage-bar-over {
      position: absolute; top: 0;
      height: 3px;
      width: 0%;
      opacity: 0.45;
      display: none;
    }
    .usage-bar-over.level-ok { background: var(--usage-ok); }
    .usage-bar-over.level-warn { background: var(--usage-warn); }
    .usage-bar-over.level-danger { background: var(--usage-danger); }
    .usage-reset, .usage-pace, .win-reset { font-size: 10px; color: #8a8a8a; }
    .usage-pace { text-align: right; }
    .sync {
      background: #152238; border: 1px solid var(--primary); color: var(--primary-strong); font-size: 11px;
      border-radius: 3px; padding: 2px 8px; cursor: pointer;
    }
    .sync:hover { background: var(--primary); color: #fff; }
    input.search {
      width: 100%; background: #1c1c1c; border: 1px solid #2a2a2a; color: #e6e6e6;
      border-radius: 4px; padding: 6px 8px; font-size: 12px; margin-bottom: 6px;
    }
    .empty { text-align: center; color: #6a6a6a; font-size: 12px; padding: 16px; }
    .hidden { display: none; }
    .model { display: flex; justify-content: space-between; align-items: center; padding: 6px 8px; background: #1a1a1a; border: 1px solid #2a2a2a; border-radius: 4px; margin-bottom: 4px; font-size: 11px; }
    .model code { color: #d0d0d0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div style="display:flex;align-items:center;gap:8px">
        <div class="mark">A</div>
        <h1>ASX Gateway<span class="port">:${port}</span></h1>
      </div>
      <div style="display:flex;align-items:center;gap:8px">
        <span id="gw-status" class="status off"><i></i>Offline</span>
        <button class="icon" type="button" onclick="refreshData()" title="Reload">↻</button>
      </div>
    </header>
    <div class="metrics">
      <div class="metric"><span>REQS</span><strong id="stat-requests">0</strong></div>
      <div class="metric"><span>TOKENS</span><strong id="stat-tokens">0</strong></div>
      <div class="metric"><span>ACCOUNTS</span><strong id="stat-accounts">0</strong></div>
      <div class="metric"><span>MODELS</span><strong id="stat-models">0</strong></div>
    </div>
    <div class="tabs">
      <button id="tab-btn-accounts" class="on" type="button" onclick="switchTab('accounts')">Accounts</button>
      <button id="tab-btn-models" type="button" onclick="switchTab('models')">Virtual Models</button>
    </div>
    <div class="body">
      <div id="tab-accounts">
        <div id="accounts-list"><div class="empty">Loading accounts...</div></div>
      </div>
      <div id="tab-models" class="hidden">
        <input id="model-search" class="search" oninput="filterModels()" type="text" placeholder="Search models">
        <div id="models-list"><div class="empty">Loading virtual models...</div></div>
      </div>
    </div>
    <footer>
      <span class="usage-reset">asx &lt;harness&gt;</span>
      <span class="usage-pace">pace from quota windows</span>
    </footer>
  </div>

  <template id="account-row-template">
    <div class="row">
      <div class="row-head">
        <div>
          <span class="prov"></span>
          <span class="name"></span>
        </div>
      </div>
      <div class="win-list"></div>
      <div class="row-foot"><span class="usage-pace"></span></div>
    </div>
  </template>

  <template id="window-block-template">
    <div class="win">
      <div class="win-head"><span class="win-label"></span><span class="win-pct"></span></div>
      <div class="usage-bar-track">
        <div class="usage-bar-elapsed"></div>
        <div class="usage-bar-fill"></div>
        <div class="usage-bar-over"></div>
      </div>
      <div class="win-reset"></div>
    </div>
  </template>

  <script>
    let cachedModels = [];

    function switchTab(tab) {
      ['accounts', 'models'].forEach(function (t) {
        document.getElementById('tab-' + t).classList.toggle('hidden', t !== tab);
        document.getElementById('tab-btn-' + t).classList.toggle('on', t === tab);
      });
    }

    function usageLevel(usedPct) {
      return usedPct <= 10 ? 'ok' : usedPct <= 30 ? 'warn' : 'danger';
    }

    // CLI chart parity per window: used-fill, level colors, elapsed shading,
    // and a dimmed over-pace segment when usage runs past elapsed time.
    function fillWindowBar(win, w) {
      var fill = win.querySelector('.usage-bar-fill');
      var over = win.querySelector('.usage-bar-over');
      var elapsed = win.querySelector('.usage-bar-elapsed');
      var pctEl = win.querySelector('.win-pct');
      var resetEl = win.querySelector('.win-reset');
      var used = Math.min(100, Math.max(0, w.usedPct));
      var level = usageLevel(used);
      var hasElapsed = w.elapsedPct != null;
      var e = hasElapsed ? Math.min(100, Math.max(0, w.elapsedPct)) : 0;
      fill.className = 'usage-bar-fill level-' + level;
      fill.style.width = (hasElapsed ? Math.min(used, e) : used) + '%';
      elapsed.style.width = (hasElapsed ? e : 0) + '%';
      if (hasElapsed && used > e) {
        over.className = 'usage-bar-over level-' + level;
        over.style.display = 'block';
        over.style.left = e + '%';
        over.style.width = (used - e) + '%';
      } else {
        over.className = 'usage-bar-over';
        over.style.display = 'none';
      }
      pctEl.textContent = 'used ' + used.toFixed(1) + '%';
      pctEl.style.color = level === 'danger' ? 'var(--usage-danger)'
        : level === 'warn' ? 'var(--usage-warn)' : 'var(--usage-ok)';
      resetEl.textContent = w.resetLabel || '';
    }

    function renderAccountRows(targetId, rows) {
      var list = document.getElementById(targetId);
      list.innerHTML = '';
      if (!rows.length) {
        list.innerHTML = '<div class="empty">No accounts configured.</div>';
        return;
      }
      var tpl = document.getElementById('account-row-template');
      var wtpl = document.getElementById('window-block-template');
      rows.forEach(function (a) {
        var node = tpl.content.cloneNode(true);
        var row = node.querySelector('.row');
        row.querySelector('.prov').textContent = a.provider || '';
        row.querySelector('.name').textContent = a.accountName;
        var wlist = row.querySelector('.win-list');
        (a.windows || []).forEach(function (w) {
          var wnode = wtpl.content.cloneNode(true);
          var win = wnode.querySelector('.win');
          win.querySelector('.win-label').textContent = w.label || '';
          fillWindowBar(win, w);
          wlist.appendChild(wnode);
        });
        var wins = a.windows || [];
        row.querySelector('.usage-pace').textContent =
          !wins.length ? 'No quota window' : (wins[0].note || '');
        list.appendChild(node);
      });
    }

    function setGatewayStatus(online) {
      var el = document.getElementById('gw-status');
      if (!el) return;
      el.className = online ? 'status' : 'status off';
      el.lastChild.textContent = online ? 'Online' : 'Offline';
    }

    async function refreshData() {
      try {
        var health = await fetch('/healthz').then(function (r) { return r.json(); });
        setGatewayStatus(health && health.status === 'ok');
      } catch (e) {
        setGatewayStatus(false);
        document.getElementById('accounts-list').innerHTML = '<div class="empty">Gateway unreachable. Start Docker, then asx gateway start.</div>';
        return;
      }
      try {
        var usageRes = await fetch('/api/usage').then(function (r) { return r.json(); });
        var modRes = await fetch('/v1/models').then(function (r) { return r.json(); });
        var rows = Array.isArray(usageRes) ? usageRes : (usageRes.rows || []);
        var totalReqs = 0;
        rows.forEach(function (s) { totalReqs += (s.requestCount || 0); });
        document.getElementById('stat-requests').innerText = totalReqs;
        document.getElementById('stat-tokens').innerText = '—';
        document.getElementById('stat-accounts').innerText = rows.length;
        document.getElementById('stat-models').innerText = (modRes.data || []).length;
        renderAccountRows('accounts-list', rows);
        cachedModels = modRes.data || [];
        renderModels(cachedModels);
      } catch (e) {
        console.error('Dashboard refresh error:', e);
      }
    }

    function renderModels(models) {
      var mlist = document.getElementById('models-list');
      mlist.innerHTML = '';
      if (!models.length) {
        mlist.innerHTML = '<div class="empty">No matching models found.</div>';
        return;
      }
      models.forEach(function (m) {
        var div = document.createElement('div');
        div.className = 'model';
        div.innerHTML = '<code title="' + m.id + '">' + m.id + '</code><button class="sync" type="button">Copy</button>';
        div.querySelector('button').onclick = function () {
          navigator.clipboard.writeText(m.id);
        };
        mlist.appendChild(div);
      });
    }

    function filterModels() {
      var q = (document.getElementById('model-search').value || '').toLowerCase();
      renderModels(cachedModels.filter(function (m) { return m.id.toLowerCase().includes(q); }));
    }

    refreshData();
    setInterval(refreshData, 30000);
  </script>
</body>
</html>`;
}
