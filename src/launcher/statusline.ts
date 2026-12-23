import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { accountHarness, listAccounts, type AccountRecord } from '../store/accounts.js';
import { atomicWriteJson, atomicWriteText } from '../store/fsutil.js';
import { withDirLockSync } from '../store/lock.js';
import { getAsxHome, getDefaultAgyDir, getDefaultClaudeHome, getLocksDir, getProfileDir } from '../store/paths.js';
import { loadSettings, updateSettings } from '../store/settings.js';
import { syncSharedSettings } from './share.js';
import footer from './footer.js' with { type: 'text' };

const server = 'asx-statusline';
const provider = { server, tool: 'statusline' };
const script = () => path.join(getAsxHome(), 'statusline.js');
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const read = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';

function syncJson(file: string, harness: string, on: boolean) {
  const backup = file + '.asx-statusline.json';
  if (!on && !fs.existsSync(backup)) return;
  const config = JSON.parse(read(file) || '{}');
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid settings object');
  const previous = fs.existsSync(backup) ? JSON.parse(read(backup)) : undefined;
  const command = [quote(process.execPath), quote(script()), harness].join(' ');
  if (on) {
    const statusLine = { type: 'command', command };
    if (previous && isDeepStrictEqual(config.statusLine, statusLine) && previous.command === command) return;
    const original = previous && config.statusLine?.command === previous.command ? previous.original : config.statusLine;
    atomicWriteJson(backup, { original, command });
    config.statusLine = statusLine;
  } else {
    if (config.statusLine?.command === previous.command) config.statusLine = previous.original;
    else return fs.unlinkSync(backup);
  }
  atomicWriteJson(file, config, fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600);
  if (!on) fs.unlinkSync(backup);
}

// Keep unrelated TOML (including comments) intact. Validate the result before writing.
type Config = { tui?: { status_line_provider?: unknown }; mcp_servers?: Record<string, unknown> };
const parse = (text: string) => Bun.TOML.parse(text) as Config;
const section = (name: string) => new RegExp(
  '^([ \\t]*\\[' + name.replaceAll('.', '\\.') + '\\][^\\n]*\\n)(?:(?![ \\t]*\\[)[^\\n]*\\n)*', 'm',
);

function syncCodex(file: string, name: string, on: boolean) {
  const backup = file + '.asx-statusline.json';
  if (!on && !fs.existsSync(backup)) return;
  const text = read(file);
  const config = parse(text);
  const previous = fs.existsSync(backup) ? JSON.parse(read(backup)) : undefined;
  const current = config.tui?.status_line_provider;
  if (current && (typeof current !== 'object' || !('server' in current) || !('tool' in current) || Object.keys(current).length !== 2)) {
    throw new Error('Unrecognized Codex status_line_provider');
  }
  const owned = isDeepStrictEqual(current, provider);
  const entry = { command: process.execPath, args: [script(), 'codex', path.dirname(file), name] };
  const existing = config.mcp_servers?.[server];
  if (on && owned && isDeepStrictEqual(existing, entry) && previous) return;
  if (existing && !previous) throw new Error('Existing asx-statusline server is not managed by ASX');
  const expected = structuredClone(config);
  const source = text && !text.endsWith('\n') ? text + '\n' : text;
  let next = source;
  if (existing && (on || isDeepStrictEqual(existing, previous.entry))) {
    next = next.replace(section('mcp_servers.' + server), '');
    delete expected.mcp_servers![server];
    if (!Object.keys(expected.mcp_servers!).length && !previous.hadServers) delete expected.mcp_servers;
  }
  const original = owned && previous ? previous.original : current;
  if (on || owned) {
    const replacement = on ? provider : previous.original;
    const inline = replacement ? 'status_line_provider = { server = ' + JSON.stringify(replacement.server) +
      ', tool = ' + JSON.stringify(replacement.tool) + ' }\n' : '';
    const table = section('tui.status_line_provider');
    const tui = /^\s*\[tui\][^\n]*\n/m;
    if (table.test(next)) {
      next = next.replace(table, () => replacement ? '[tui.status_line_provider]\nserver = ' +
        JSON.stringify(replacement.server) + '\ntool = ' + JSON.stringify(replacement.tool) + '\n' : '');
    } else if (current) {
      next = next.replace(/^([ \t]*status_line_provider[ \t]*=.*\n)/m, () => inline);
    } else if (tui.test(next)) {
      next = next.replace(tui, header => header + inline);
    } else {
      next += '[tui]\n' + inline;
    }
    expected.tui ??= {};
    if (replacement) expected.tui.status_line_provider = replacement;
    else {
      delete expected.tui.status_line_provider;
      if (!Object.keys(expected.tui).length && !previous.hadTui) {
        next = next.replace(tui, '');
        delete expected.tui;
      }
    }
  }
  if (on) {
    next += '[mcp_servers.' + server + ']\ncommand = ' + JSON.stringify(entry.command) + '\nargs = ' + JSON.stringify(entry.args) + '\n';
    (expected.mcp_servers ??= {})[server] = entry;
  }
  if (!isDeepStrictEqual(parse(next), expected)) throw new Error('Cannot safely edit Codex TOML');
  if (on) atomicWriteJson(backup, {
    original, entry, hadServers: previous?.hadServers ?? !!config.mcp_servers, hadTui: previous?.hadTui ?? !!config.tui,
  });
  if (next !== text) atomicWriteText(file, next, fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600);
  if (!on) fs.unlinkSync(backup);
}

function sync(account: AccountRecord, on: boolean, shareSettings: boolean) {
  const harness = accountHarness(account);
  if (!['codex', 'claude', 'agy'].includes(harness)) return;
  const profile = account.profileDir ?? getProfileDir(account.provider, account.name);
  const shared = path.join(getDefaultClaudeHome(), 'settings.json');
  let file = path.join(harness === 'agy' ? getDefaultAgyDir() : profile, harness === 'codex' ? 'config.toml' : 'settings.json');
  const linkShared = on && harness === 'claude' && shareSettings && !fs.existsSync(file);
  if (linkShared) file = shared;
  if (fs.existsSync(file)) file = fs.realpathSync(file);
  if (on && read(script()) !== footer) atomicWriteText(script(), footer);
  if (harness === 'codex') syncCodex(file, account.name, on);
  else syncJson(file, harness, on);
  if (linkShared) syncSharedSettings('claude', profile, true);
}

export function syncStatuslines(enabled?: boolean, account?: AccountRecord) {
  return withDirLockSync(path.join(getLocksDir(), 'statusline.lock'), () => {
    const settings = enabled === undefined ? loadSettings() : updateSettings({ statusline: enabled });
    const on = settings.statusline;
    const errors = new Set<string>();
    function attempt(label: string, action: () => void) {
      try { action(); }
      catch (e) {
        const reason = e instanceof SyntaxError ? 'invalid configuration' : String(e);
        errors.add('Statusline for ' + label + ': ' + reason);
      }
    }
    for (const target of account ? [account] : listAccounts()) {
      attempt(target.name, () => sync(target, on, settings.shareSettings));
    }
    // A shared home can outlive its last registered account.
    if (!on && !account) {
      attempt('claude', () => syncJson(path.join(getDefaultClaudeHome(), 'settings.json'), 'claude', false));
      attempt('agy', () => syncJson(path.join(getDefaultAgyDir(), 'settings.json'), 'agy', false));
    }
    if (errors.size) throw new Error([...errors].join('\n'));
  });
}

export function ensureStatusline(account: AccountRecord) {
  if (!['codex', 'claude', 'agy'].includes(accountHarness(account))) return;
  try {
    syncStatuslines(undefined, account);
  } catch (error) {
    console.warn(error instanceof Error ? error.message : String(error));
  }
}
