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
    input, textarea { user-select: text; -webkit-user-select: text; }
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
    .search-row {
      position: sticky; top: 0; z-index: 3;
      display: flex; align-items: center; gap: 6px;
      background: var(--bg); padding: 0 0 8px;
    }
    .search-icon { color: var(--muted); font-size: 13px; flex-shrink: 0; }
    input.search {
      flex: 1; min-width: 0; background: #1c1c1c; border: 1px solid #2a2a2a; color: #e6e6e6;
      border-radius: 4px; padding: 7px 8px; font-size: 12px;
    }
    input.search:focus { outline: none; border-color: var(--primary); }
    .search-clear {
      background: none; border: 0; color: var(--muted); cursor: pointer;
      font-size: 16px; line-height: 1; padding: 2px 4px; flex-shrink: 0;
    }
    .search-clear:hover { color: var(--text); }
    .search-count { font-size: 10px; color: var(--muted); white-space: nowrap; flex-shrink: 0; }
    .empty { text-align: center; color: #6a6a6a; font-size: 12px; padding: 16px; }
    .hidden { display: none; }
    .model-card {
      background: #1a1a1a; border: 1px solid #2a2a2a; border-radius: 5px;
      padding: 8px 10px; margin-bottom: 6px;
    }
    .model-card-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
    .model-label { font-size: 12px; font-weight: 500; color: #f0f0f0; }
    .model-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; color: #9a9a9a; }
    .model-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .chip {
      background: #152238; border: 1px solid var(--primary); color: var(--primary-strong);
      font-size: 11px; border-radius: 999px; padding: 2px 8px; cursor: pointer;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .chip:hover { background: var(--primary); color: #fff; }
    .chip-preferred { background: var(--primary); color: #fff; }
    .chip-off { opacity: 0.4; border-style: dashed; }
    .route-bar { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; font-size: 11px; color: var(--muted); }
    .route-bar label { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; color: var(--text); }
    .prio-panel {
      background: #161616; border: 1px solid #2a2a2a; border-radius: 5px;
      padding: 8px; margin-bottom: 8px; font-size: 11px;
    }
    .prio-family { display: flex; align-items: flex-start; gap: 8px; margin: 6px 0; flex-wrap: wrap; }
    .prio-family-name { width: 64px; color: #c0c0c0; padding-top: 4px; }
    .prio-family-backends { display: flex; flex-wrap: wrap; gap: 4px; flex: 1; }
    .prio-be {
      display: inline-flex; align-items: center; gap: 2px;
      background: #1c1c1c; border: 1px solid #333; border-radius: 999px; padding: 1px 4px 1px 8px;
    }
    .prio-be.off { opacity: 0.4; }
    .prio-be button { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: 10px; padding: 0 3px; }
    .prio-be button:hover { color: var(--primary-strong); }
    .prio-hint { font-size: 10px; color: #6a6a6a; margin-top: 4px; }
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
        <div class="route-bar">
          <label><input id="prio-enabled" type="checkbox" checked onchange="togglePriority()"> Backend priority</label>
          <button class="sync" type="button" onclick="togglePrioPanel()">Families</button>
        </div>
        <div id="prio-panel" class="prio-panel hidden"></div>
        <div class="search-row">
          <span class="search-icon" aria-hidden="true">⌕</span>
          <input id="model-search" class="search" type="text" placeholder="Search models, accounts, providers"
            autocomplete="off" spellcheck="false" oninput="filterModels()" aria-label="Search virtual models">
          <button id="model-search-clear" class="search-clear hidden" type="button" onclick="clearModelSearch()" title="Clear">×</button>
          <span id="model-search-count" class="search-count"></span>
        </div>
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
    let cachedGroups = [];
    let cachedPolicy = { enabled: true, families: {}, models: {} };
    let familyLabels = {};

    function switchTab(tab) {
      ['accounts', 'models'].forEach(function (t) {
        document.getElementById('tab-' + t).classList.toggle('hidden', t !== tab);
        document.getElementById('tab-btn-' + t).classList.toggle('on', t === tab);
      });
      if (tab === 'models') {
        var search = document.getElementById('model-search');
        if (search) setTimeout(function () { search.focus(); }, 0);
      }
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
      el.className = online ? 'status on' : 'status off';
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
        cachedModels = modRes.data || [];
        var grouped = await fetch('/api/model-groups').then(function (r) { return r.json(); });
        cachedPolicy = grouped.policy || cachedPolicy;
        familyLabels = grouped.families || familyLabels;
        cachedGroups = grouped.groups || [];
        document.getElementById('prio-enabled').checked = !!cachedPolicy.enabled;
        document.getElementById('stat-models').innerText = cachedGroups.length;
        renderAccountRows('accounts-list', rows);
        renderPrioPanel();
        filterModels();
      } catch (e) {
        console.error('Dashboard refresh error:', e);
      }
    }

    function renderModels(groups) {
      var mlist = document.getElementById('models-list');
      mlist.innerHTML = '';
      if (!groups.length) {
        mlist.innerHTML = '<div class="empty">No matching models found.</div>';
        return;
      }
      groups.forEach(function (g) {
        var card = document.createElement('div');
        card.className = 'model-card';
        var head = document.createElement('div');
        head.className = 'model-card-head';
        var name = document.createElement('span');
        name.className = 'model-label';
        name.textContent = g.label;
        var id = document.createElement('span');
        id.className = 'model-id';
        id.textContent = g.modelId;
        head.appendChild(name);
        head.appendChild(id);
        card.appendChild(head);
        var chips = document.createElement('div');
        chips.className = 'model-chips';
        g.accounts.forEach(function (a) {
          var chip = document.createElement('button');
          chip.className = 'chip'
            + (a.preferred ? ' chip-preferred' : '')
            + (a.enabled === false ? ' chip-off' : '');
          chip.type = 'button';
          chip.textContent = a.chipLabel;
          chip.title = (a.preferred ? 'Preferred · ' : '') + a.virtualId + ' · shift-click to prefer';
          chip.onclick = function (ev) {
            if (ev.shiftKey) { preferBackend(g.modelId, a.provider); return; }
            navigator.clipboard.writeText(a.virtualId);
          };
          chips.appendChild(chip);
        });
        card.appendChild(chips);
        mlist.appendChild(card);
      });
    }

    function compactSearchText(s) {
      return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    }
    function modelGroupMatchesQuery(g, query) {
      var raw = String(query || '').trim().toLowerCase();
      if (!raw) return true;
      var hay = [g.label, g.modelId, g.family].concat(
        (g.accounts || []).map(function (a) {
          return [a.chipLabel, a.accountName, a.provider, a.virtualId].join(' ');
        }),
      ).join(' ').toLowerCase();
      var compactHay = compactSearchText(hay);
      return raw.split(/\s+/).every(function (tok) {
        if (hay.indexOf(tok) !== -1) return true;
        var compact = compactSearchText(tok);
        return compact.length > 0 && compactHay.indexOf(compact) !== -1;
      });
    }
    function filterModels() {
      var input = document.getElementById('model-search');
      var q = input ? (input.value || '') : '';
      var clear = document.getElementById('model-search-clear');
      var count = document.getElementById('model-search-count');
      var matched = cachedGroups.filter(function (g) { return modelGroupMatchesQuery(g, q); });
      if (clear) clear.classList.toggle('hidden', !String(q).trim());
      if (count) {
        count.textContent = cachedGroups.length
          ? (String(q).trim() ? matched.length + ' / ' + cachedGroups.length : String(cachedGroups.length))
          : '';
      }
      renderModels(matched);
    }
    function clearModelSearch() {
      var input = document.getElementById('model-search');
      if (input) input.value = '';
      filterModels();
      if (input) input.focus();
    }
    document.addEventListener('keydown', function (ev) {
      var tag = (ev.target && ev.target.tagName) || '';
      var typing = tag === 'INPUT' || tag === 'TEXTAREA';
      if (ev.key === 'Escape' && typing && ev.target && ev.target.id === 'model-search') {
        clearModelSearch();
        ev.preventDefault();
        return;
      }
      if (ev.key === '/' && !typing && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        switchTab('models');
        ev.preventDefault();
      }
    });

    function togglePrioPanel() {
      document.getElementById('prio-panel').classList.toggle('hidden');
      renderPrioPanel();
    }

    function renderPrioPanel() {
      var panel = document.getElementById('prio-panel');
      if (!panel || panel.classList.contains('hidden')) return;
      panel.innerHTML = '';
      var hint = document.createElement('div');
      hint.className = 'prio-hint';
      hint.textContent = 'Order is left-to-right preferred. Click a name to enable/disable. Arrows reorder. Shift-click a model chip to pin that backend for the model.';
      panel.appendChild(hint);
      var families = cachedPolicy.families || {};
      Object.keys(families).forEach(function (key) {
        var fam = families[key];
        var row = document.createElement('div');
        row.className = 'prio-family';
        var name = document.createElement('label');
        name.className = 'prio-family-name';
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = fam.enabled !== false;
        cb.onchange = function () { fam.enabled = cb.checked; savePolicy(); };
        name.appendChild(cb);
        name.appendChild(document.createTextNode(' ' + (familyLabels[key] || key)));
        row.appendChild(name);
        var list = document.createElement('div');
        list.className = 'prio-family-backends';
        (fam.backends || []).forEach(function (b, i) {
          var wrap = document.createElement('span');
          wrap.className = 'prio-be' + (b.enabled === false ? ' off' : '');
          var lab = document.createElement('button');
          lab.type = 'button';
          lab.textContent = b.id;
          lab.title = b.enabled === false ? 'Enable' : 'Disable';
          lab.onclick = function () { b.enabled = b.enabled === false; savePolicy(); };
          wrap.appendChild(lab);
          var up = document.createElement('button');
          up.type = 'button';
          up.textContent = '↑';
          up.onclick = function () { moveBackend(key, i, -1); };
          var down = document.createElement('button');
          down.type = 'button';
          down.textContent = '↓';
          down.onclick = function () { moveBackend(key, i, 1); };
          wrap.appendChild(up);
          wrap.appendChild(down);
          list.appendChild(wrap);
        });
        row.appendChild(list);
        panel.appendChild(row);
      });
    }

    function moveBackend(family, index, dir) {
      var fam = cachedPolicy.families[family];
      if (!fam) return;
      var j = index + dir;
      if (j < 0 || j >= fam.backends.length) return;
      var tmp = fam.backends[index];
      fam.backends[index] = fam.backends[j];
      fam.backends[j] = tmp;
      savePolicy();
    }

    async function savePolicy() {
      await fetch('/api/route-priority', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: cachedPolicy }),
      }).then(function (r) { return r.json(); }).then(function (body) {
        if (body.policy) cachedPolicy = body.policy;
      });
      await reloadGroups();
    }

    async function togglePriority() {
      cachedPolicy.enabled = document.getElementById('prio-enabled').checked;
      await savePolicy();
    }

    async function preferBackend(modelId, provider) {
      await fetch('/api/route-priority/prefer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: modelId, provider: provider }),
      }).then(function (r) { return r.json(); }).then(function (body) {
        if (body.policy) cachedPolicy = body.policy;
      });
      await reloadGroups();
    }

    async function reloadGroups() {
      var grouped = await fetch('/api/model-groups').then(function (r) { return r.json(); });
      cachedPolicy = grouped.policy || cachedPolicy;
      familyLabels = grouped.families || familyLabels;
      cachedGroups = grouped.groups || [];
      document.getElementById('prio-enabled').checked = !!cachedPolicy.enabled;
      document.getElementById('stat-models').innerText = cachedGroups.length;
      renderPrioPanel();
      filterModels();
    }

    refreshData();
    setInterval(refreshData, 30000);
  </script>
</body>
</html>`;
}
