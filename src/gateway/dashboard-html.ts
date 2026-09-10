export function generateDashboardHtml(port: number): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>ASX Central Gateway</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      width: 100%;
      height: 100%;
      margin: 0;
      padding: 0;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, sans-serif;
      user-select: none;
      background: #111111;
      color: #e6e6e6;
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
    header { border-bottom: 1px solid #2c2c2c; }
    footer { border-top: 1px solid #2c2c2c; font-size: 11px; color: #8a8a8a; }
    .mark {
      height: 22px; width: 22px; border-radius: 4px;
      background: #2a2a2a; color: #f0f0f0;
      display: flex; align-items: center; justify-content: center;
      font-size: 12px; font-weight: 700;
    }
    h1 { margin: 0; font-size: 13px; font-weight: 600; letter-spacing: 0.02em; }
    .port { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #8a8a8a; font-size: 10px; margin-left: 6px; }
    .status {
      display: inline-flex; align-items: center; gap: 6px;
      font-size: 11px; color: #b0b0b0; border: 1px solid #333; border-radius: 999px;
      padding: 2px 8px; background: #161616;
    }
    .status i { width: 6px; height: 6px; border-radius: 50%; background: #c8c8c8; display: inline-block; }
    .status.off { color: #8a8a8a; }
    .status.off i { background: #555; }
    button.icon {
      background: none; border: 0; color: #8a8a8a; cursor: pointer; padding: 4px;
    }
    button.icon:hover { color: #f0f0f0; }
    .metrics {
      display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px;
      padding: 6px 12px; background: #161616; border-bottom: 1px solid #2c2c2c;
      text-align: center; flex-shrink: 0;
    }
    .metric { background: #1c1c1c; border: 1px solid #2a2a2a; border-radius: 4px; padding: 4px 2px; }
    .metric span { display: block; font-size: 10px; color: #8a8a8a; }
    .metric strong { font-size: 13px; color: #f0f0f0; }
    .tabs {
      display: flex; gap: 2px; padding: 8px 12px 0; border-bottom: 1px solid #2c2c2c;
      background: #111; flex-shrink: 0;
    }
    .tabs button {
      background: none; border: 0; border-bottom: 2px solid transparent;
      color: #8a8a8a; font-size: 12px; padding: 6px 12px; cursor: pointer;
    }
    .tabs button.on { color: #f0f0f0; border-bottom-color: #c8c8c8; }
    .body { flex: 1; overflow-y: auto; padding: 8px 12px; }
    .wrap { display: flex; flex-direction: column; height: 100%; }
    .row {
      background: #1a1a1a; border: 1px solid #2a2a2a; border-radius: 5px;
      padding: 8px 10px; margin-bottom: 6px;
    }
    .row-head, .row-meta { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .name { font-size: 12px; font-weight: 500; color: #f0f0f0; }
    .prov { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; color: #9a9a9a; text-transform: uppercase; }
    .pct { font-size: 11px; color: #bdbdbd; font-variant-numeric: tabular-nums; }
    .usage-bar-track {
      height: 2px;
      background: #2e2e2e;
      position: relative;
      margin: 6px 0 5px;
      overflow: visible;
    }
    .usage-bar-fill {
      height: 2px;
      background: #8a8a8a;
      width: 0%;
    }
    .usage-bar-fill.verdict-last-10 { background: #c8c8c8; }
    .usage-bar-fill.verdict-early-depletion { background: #ececec; }
    .usage-bar-tick {
      position: absolute; top: -1px; width: 1px; height: 4px; background: #6a6a6a; display: none;
    }
    .usage-reset, .usage-pace { font-size: 10px; color: #8a8a8a; }
    .usage-pace { text-align: right; }
    .na { color: #6a6a6a; }
    .chip {
      font-size: 10px; border: 1px solid #333; border-radius: 3px; padding: 1px 6px; color: #b0b0b0;
    }
    .sync {
      background: #242424; border: 1px solid #333; color: #d0d0d0; font-size: 11px;
      border-radius: 3px; padding: 2px 8px; cursor: pointer;
    }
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
      <button id="tab-btn-accounts" class="on" type="button" onclick="switchTab('accounts')">Accounts &amp; Vault</button>
      <button id="tab-btn-models" type="button" onclick="switchTab('models')">Virtual Models</button>
      <button id="tab-btn-usage" type="button" onclick="switchTab('usage')">Usage</button>
    </div>
    <div class="body">
      <div id="tab-accounts">
        <div id="accounts-list"><div class="empty">Loading accounts...</div></div>
      </div>
      <div id="tab-models" class="hidden">
        <input id="model-search" class="search" oninput="filterModels()" type="text" placeholder="Search models">
        <div id="models-list"><div class="empty">Loading virtual models...</div></div>
      </div>
      <div id="tab-usage" class="hidden">
        <div id="usage-list"><div class="empty">No usage recorded yet.</div></div>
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
        <span class="pct"></span>
      </div>
      <div class="usage-bar-track">
        <div class="usage-bar-fill"></div>
        <div class="usage-bar-tick"></div>
      </div>
      <div class="row-meta">
        <span class="usage-reset"></span>
        <span class="usage-pace"></span>
      </div>
    </div>
  </template>

  <script>
    let cachedModels = [];

    function switchTab(tab) {
      ['accounts', 'models', 'usage'].forEach(function (t) {
        document.getElementById('tab-' + t).classList.toggle('hidden', t !== tab);
        document.getElementById('tab-btn-' + t).classList.toggle('on', t === tab);
      });
    }

    function fillBar(root, row) {
      var fill = root.querySelector('.usage-bar-fill');
      var tick = root.querySelector('.usage-bar-tick');
      var resetEl = root.querySelector('.usage-reset');
      var paceEl = root.querySelector('.usage-pace');
      var pctEl = root.querySelector('.pct');
      fill.className = 'usage-bar-fill';
      if (row.na || !row.pace) {
        fill.style.width = '0%';
        pctEl.textContent = 'n/a';
        pctEl.classList.add('na');
        resetEl.textContent = '';
        paceEl.textContent = 'No quota window';
        tick.style.display = 'none';
        return;
      }
      pctEl.classList.remove('na');
      var left = Math.max(0, row.pace.remainingPct);
      pctEl.textContent = Math.round(left) + '% left';
      fill.style.width = Math.min(100, row.barPct) + '%';
      fill.classList.add('verdict-' + row.pace.verdict);
      resetEl.textContent = row.resetLabel || '';
      paceEl.textContent = row.pace.note || '';
      if (row.pace.evenPacePct != null && !row.pace.tooYoung) {
        tick.style.display = 'block';
        tick.style.left = Math.min(100, row.pace.evenPacePct) + '%';
      } else {
        tick.style.display = 'none';
      }
    }

    function renderAccountRows(targetId, rows, withActions) {
      var list = document.getElementById(targetId);
      list.innerHTML = '';
      if (!rows.length) {
        list.innerHTML = '<div class="empty">No accounts configured.</div>';
        return;
      }
      var tpl = document.getElementById('account-row-template');
      rows.forEach(function (a) {
        var node = tpl.content.cloneNode(true);
        var row = node.querySelector('.row');
        row.querySelector('.prov').textContent = a.provider || '';
        row.querySelector('.name').textContent = a.accountName;
        fillBar(row, a);
        if (withActions) {
          var meta = row.querySelector('.row-meta');
          var chip = document.createElement('span');
          chip.className = 'chip';
          chip.textContent = a.hasToken ? 'Ready' : 'No token';
          var btn = document.createElement('button');
          btn.className = 'sync';
          btn.type = 'button';
          btn.textContent = 'Sync';
          btn.onclick = function () { triggerRefresh(a.accountName); };
          meta.appendChild(chip);
          meta.appendChild(btn);
        }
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
        renderAccountRows('accounts-list', rows, true);
        renderAccountRows('usage-list', rows, false);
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

    async function triggerRefresh(name) {
      try {
        var res = await fetch('/api/refresh/' + encodeURIComponent(name), { method: 'POST' });
        var j = await res.json();
        refreshData();
        if (!j.ok) console.warn('Sync failed', j.error);
      } catch (e) {
        console.warn('Network error', e);
      }
    }

    refreshData();
    setInterval(refreshData, 8000);
  </script>
</body>
</html>`;
}
