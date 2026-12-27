// Installed as a standalone Bun program. JSON on stdin for Claude/AGY, MCP for Codex.
import { Database } from 'bun:sqlite';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { promisify } from 'node:util';

const [, , harness, home, account] = process.argv;
const uri = 'ui://asx-statusline/footer';
const tool = {
  name: 'statusline', title: 'ASX statusline', description: 'Show model, permissions and context usage.',
  inputSchema: { type: 'object', properties: {} },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: uri }] } },
};

function clean(value) {
  return String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');
}

const run = promisify(execFile);

// The Codex MCP server lives across renders. Share one refresh per key and
// serve the last value immediately. Only the first frame gets a short grace period.
const cache = new Map();
function cached(key, load) {
  let entry = cache.get(key);
  if (entry?.pending || entry?.expires > performance.now()) return entry.value;
  const first = !entry;
  if (first) {
    if (cache.size >= 32) cache.delete(cache.keys().next().value);
    entry = {};
    cache.set(key, entry);
  }
  entry.pending = load().then(value => { entry.value = value; })
    .catch(error => {
      // A timed-out refresh can use the previous value, a missing repo cannot.
      if (!error.killed && !error.signal) entry.value = undefined;
    })
    .finally(() => {
      entry.pending = null;
      entry.expires = performance.now() + 1000;
    });
  if (first) return Promise.race([entry.pending, Bun.sleep(30)]).then(() => entry.value);
  return entry.value;
}

async function branch(cwd) {
  const { stdout } = await run('git', [
    '--no-optional-locks', '-c', 'core.quotePath=false', 'status', '--porcelain', '--branch', '--untracked-files=no',
  ], { cwd, timeout: harness === 'codex' ? 600 : 150, encoding: 'utf8' });
  const [head, ...changes] = stdout.trim().split('\n');
  const ref = head.replace(/^## (No commits yet on |Initial commit on )?/, '').split('...')[0];
  return { ref: clean(ref), dirty: changes.length ? '*' : '' };
}

const maxBranchChars = 30;
function branchLabel({ ref, dirty }, columns = Infinity) {
  const chars = Array.from(new Intl.Segmenter().segment(ref), part => part.segment);
  const limit = columns - 2 - dirty.length;
  if (chars.length <= maxBranchChars && Bun.stringWidth(ref) <= limit) return '(' + ref + dirty + ')';
  const prefix = chars.slice(0, maxBranchChars - 1);
  while (prefix.length && Bun.stringWidth(prefix.join('') + '…') > limit) prefix.pop();
  return prefix.length ? '(' + prefix.join('') + '…' + dirty + ')' : '';
}

function modelLabel(t) {
  let name = t.model?.display_name || t.model?.id || { codex: 'Codex', claude: 'Claude', agy: 'AGY' }[harness];
  if (/^gpt[- ]/i.test(name)) {
    name = name.replace(/^gpt[- ]+/i, '').replaceAll('-', ' ').replace(/\bastra\b/i, 'Astra');
  }
  const suffix = name.match(/\s*\((xhigh|high|medium|low)\)$/i);
  if (suffix) name = name.slice(0, suffix.index);
  const effort = t.model?.reasoning_level || t.model?.effort || t.effort?.level || suffix?.[1];
  if (!effort) return name;
  const short = { xhigh: 'xhi', high: 'hig', medium: 'med', low: 'low' }[String(effort).toLowerCase()] || effort;
  return name.toLowerCase().endsWith('(' + short + ')') ? name : name + ' (' + short + ')';
}

let lastBypass;
function storedBypass(id) {
  if (!id || !home) return;
  if (lastBypass?.id === id && lastBypass.expires > performance.now()) return lastBypass.value;
  let db;
  try {
    db = new Database(path.join(process.env.CODEX_HOME || home, 'state_5.sqlite'), { readonly: true });
    db.run('PRAGMA busy_timeout = 0');
    const row = db.query("SELECT approval_mode, json_extract(sandbox_policy, '$.type') AS sandbox FROM threads WHERE id = ?").get(id);
    const value = row && row.approval_mode === 'never' && row.sandbox === 'disabled';
    lastBypass = { id, value, expires: performance.now() + 1000 };
    return value;
  } catch { return; }
  finally { db?.close(); }
}

function badge(t, launchBypass) {
  if (harness === 'codex') {
    const never = t.approval?.policy === 'never';
    const auto = t.approval?.reviewer === 'auto-review';
    if (never && (t.permissions?.type === 'disabled' || (!t.permissions?.type && !auto && (storedBypass(t.id) ?? launchBypass)))) return 'bypass';
    if (auto) return 'auto';
    if (never) return t.permissions?.display_name ? t.permissions.display_name + ' · approval=never' : 'approval=never';
    return '';
  }
  const mode = t.permission_mode || t.cycle_mode || process.env.ASX_LAUNCH_MODE;
  if (mode === 'bypassPermissions') return 'bypass';
  return mode === 'default' ? '' : mode;
}

async function launcherInfo(cwd, width) {
  if (home && cwd) {
    const dir = path.join(home, '.asx-pids');
    const files = await readdir(dir).catch(() => []);
    const markers = await Promise.all(files.filter(f => /^\d+\.pid$/.test(f)).map(async file => {
      try {
        process.kill(parseInt(file, 10), 0);
        const [, info] = (await readFile(path.join(dir, file), 'utf8')).split('\n');
        if (!info) return;
        const marker = JSON.parse(info);
        if (marker.cwd === cwd && Number.isInteger(marker.columns) && marker.columns > 0) return marker;
      } catch { /* An older launcher or a window that just closed. */ }
    }));
    // Multiple windows can share an account and directory. Fit the narrowest.
    const matches = markers.filter(Boolean);
    const modes = matches.filter(m => typeof m.bypass === 'boolean');
    if (matches.length) return {
      columns: Math.min(...matches.map(m => m.columns)),
      // Before the first prompt there may be no thread row. Older launchers only report width.
      bypass: modes.length > 0 && modes.every(m => m.bypass),
    };
  }
  if (width) return;
  const { stdout } = await run('/bin/sh', ['-c', 'exec stty size < /dev/tty'], { timeout: 150 });
  return { columns: Number(stdout.trim().split(/\s+/)[1]) };
}

async function render(t) {
  const fields = [];
  const add = (value, color, separate = true) => {
    if (!value) return;
    const field = { text: clean(value), color, separate };
    fields.push(field);
    return field;
  };
  const cwd = t.workspace?.current_dir || t.workspace?.cwd || t.cwd || t.workspace?.project_dir;
  const dir = add(cwd && (path.basename(cwd) || cwd), 'status-path');
  const [ref, launcher] = await Promise.all([
    cwd && (harness === 'codex' ? cached('git:' + cwd, () => branch(cwd)) : branch(cwd).catch(() => null)),
    harness === 'codex' && cached('launcher:' + cwd, () => launcherInfo(cwd, t.terminal_width)),
  ]);
  const width = Math.max(1, (Number(t.terminal_width) || launcher?.columns || Number(process.env.COLUMNS) || 80) - (harness === 'agy' ? 2 : 4));
  const git = add(ref && branchLabel(ref), 'status-branch', false);
  const model = add(modelLabel(t), 'status-model');
  const mode = badge(t, launcher?.bypass);
  const badgeField = mode && add('[' + mode + ']', mode === 'bypass' ? 'red' : 'yellow', false);
  const used = t.usage?.context?.used_percentage ?? t.context_window?.used_percentage;
  const pct = Math.min(100, Math.max(0, Math.round(Number(used) || 0)));
  const ctx = add('ctx ' + pct + '%', pct >= 85 ? 'red' : pct >= 70 ? 'yellow' : 'green');
  const phase = t.agent?.state || t.agent_state;
  const state = add(['waiting', 'working', 'thinking'].includes(phase) && phase, 'status-state');
  const id = account || process.env.ASX_ACCOUNT;
  const label = add(id && '[asx] ' + id, 'status-metadata');

  let separators = true;
  function row() {
    const nodes = [];
    for (const field of fields) {
      if (!field.text) continue;
      if (nodes.length && separators && field.separate) nodes.push({ text: '│', color: 'status-metadata' });
      nodes.push(field);
    }
    return nodes;
  }
  const rowWidth = () => row().reduce((n, f) => n + Bun.stringWidth(f.text) + 1, -1);
  const tooWide = () => rowWidth() > width;
  if (git && tooWide()) {
    const room = () => width - rowWidth() + Bun.stringWidth(git.text);
    // Preserve short names and a readable prefix before spending space on dividers.
    const minimum = Math.min(Bun.stringWidth(git.text), 12 + 2 + ref.dirty.length);
    if (room() < minimum && state) state.text = '';
    for (const field of [label, ctx, model]) {
      if (room() >= minimum) break;
      if (field) field.separate = false;
    }
    if (room() < minimum) ctx.text = pct + '%';
    if (tooWide()) git.text = branchLabel(ref, room());
  }
  if (state && tooWide()) state.text = '';
  if (tooWide()) separators = false;
  if (dir && tooWide()) dir.text = '';
  if (tooWide()) ctx.text = pct + '%';
  if (tooWide()) model.text = model.text.replace(/ \([^()]*\)$/, '');
  if (label && tooWide()) label.text = '';
  if (tooWide()) model.text = '';
  if (badgeField && tooWide()) badgeField.text = '';
  if (tooWide()) ctx.text = '…';

  // A shared Codex daemon may have no controlling terminal. Limit text as
  // well as the row, otherwise individual fields can still wrap on resize.
  const children = row().map(({ text, color }) => ({ type: 'text', props: { color, maxLines: 1 }, children: [text] }));
  return { type: 'row', props: { gap: 1, wrap: 'nowrap' }, children };
}

async function respond(method, params) {
  switch (method) {
    case 'initialize': return {
      protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'asx-statusline', version: '1.0' },
    };
    case 'ping': return {};
    case 'tools/list': return { tools: [tool] };
    case 'tools/call':
      if (params?.name !== tool.name) break;
      return { content: [{ type: 'text', text: 'Statusline resource ' + uri }] };
    case 'resources/list': return { resources: [{ name: 'footer', uri, mimeType: 'application/json' }] };
    case 'resources/templates/list': return { resourceTemplates: [] };
    case 'resources/read': {
      if (params?.uri !== uri) break;
      const thread = params._meta?.['com.openai/codex-statusline-state']?.thread ?? {};
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(await render(thread)) }] };
    }
    default: throw { code: -32601, message: 'Method not found' };
  }
  throw { code: -32602, message: 'Invalid parameters' };
}

if (harness === 'codex') {
  for await (const line of createInterface({ input: process.stdin })) {
    const reply = { jsonrpc: '2.0', id: null };
    try {
      const request = JSON.parse(line);
      if (!Object.hasOwn(request, 'id')) continue;
      reply.id = request.id;
      reply.result = await respond(request.method, request.params);
    } catch (error) {
      reply.error = error.code < 0 ? error : { code: -32603, message: 'Invalid statusline request' };
    }
    console.log(JSON.stringify(reply));
  }
} else {
  const colors = { 'status-path': 1, 'status-branch': 36, 'status-model': 34, 'status-metadata': 2, 'status-state': 36, red: 31, yellow: 33, green: 32 };
  const row = await render(JSON.parse(await Bun.stdin.text() || '{}'));
  console.log(row.children.map(node => '\x1b[' + colors[node.props.color] + 'm' + node.children[0] + '\x1b[0m').join(' '));
}
