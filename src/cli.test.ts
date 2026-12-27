import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StatsDb } from './store/sqlite.js';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-cli-'));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function cli(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, path.join(import.meta.dir, 'cli.ts'), ...args], {
    env: {
      ...process.env,
      ASX_HOME: home,
      HOME: path.join(home, 'user'),
      ZDOTDIR: home,
      NO_COLOR: '1',
      PATH: home,
      TMUX: undefined,
      STY: undefined,
      TERM_PROGRAM: undefined,
      ITERM_SESSION_ID: undefined,
      LC_TERMINAL: undefined,
    },
    stdin: 'ignore',
  });
  return { status: result.exitCode, out: result.stdout.toString().trim(), err: result.stderr.toString().trim() };
}

function complete(...words: string[]) {
  const { status, out, err } = cli('__complete', ...words);
  expect(status).toBe(0);
  expect(err).toBe('');
  return out ? out.split('\n') : [];
}

function seedAccounts() {
  fs.writeFileSync(path.join(home, 'accounts.json'), JSON.stringify({
    active: { codex: 'work' },
    accounts: [
      { name: 'work', provider: 'codex', kind: 'native_profile', label: 'private label' },
      { name: 'other', provider: 'claude', kind: 'native_profile' },
      { name: 'disabled', provider: 'codex', kind: 'native_profile', disabled: true },
      { name: 'custom', provider: 'zai', kind: 'env_key', envConfig: { apiKey: 'hidden', targetHarness: 'codex' } },
    ].map((record) => ({ ...record, addedAt: '2026-01-01' })),
  }));
}

describe('CLI shortcuts and completion', () => {
  it('routes aliases to the original commands, including service subcommands', () => {
    for (const [alias, name] of Object.entries({ mv: 'rename', u: 'usage', stat: 'stats', st: 'status', svc: 'service' })) {
      const result = cli(alias, '--help');
      expect(result.status).toBe(0);
      expect(result.out).toContain(`Usage: asx ${name}|${alias}`);
    }
    expect(cli('svc', 'status', '--help').out).toContain('Show OS background service status');
    expect(cli('--help').out).toContain('sessions|ss');
  });

  it('offers commands, nested commands, aliases, options and only valid option values', () => {
    expect(complete()).toEqual(expect.arrayContaining(['sessions', 'ss', 'search', 'svc', 'completion', 'cx']));
    expect(complete('stats')).toEqual(expect.arrayContaining(['daily', 'weekly', 'chart']));
    expect(complete('stats', 'chart', '--metric')).toEqual(['tokens', 'cost', 'requests']);
    expect(cli('stats', '--daily', '--weekly').status).not.toBe(0);
    expect(cli('stats', 'daily', '--metric', 'cost').status).not.toBe(0);
    expect(complete('svc')).toEqual(expect.arrayContaining(['start', 'stop', 'status']));
    expect(complete('ss', 'two words', '-p', 'codex')).toContain('--resume');
    expect(complete('search', '--provider')).toContain('grok');
    expect(complete('ss', '--')).toEqual([]);
    expect(complete('ss', '--json')).not.toContain('--resume');
    expect(complete('ss', '-r', '1')).not.toContain('--json');
    expect(complete('cx', 'work', 'exec')).toEqual([]);
    expect(complete('add', '--api-key')).toEqual([]);
    expect(complete('usage', 'live')).toContain('claude');
    expect(complete('p')).not.toContain('--auto');
    expect(complete('p')).toContain('-o');
    expect(fs.existsSync(path.join(home, 'stats.sqlite'))).toBe(false);
  });

  it('limits desktop launch to enabled native Codex and Claude accounts', () => {
    seedAccounts();
    expect(complete('desktop').filter(v => !v.startsWith('-'))).toEqual(['work', 'other']);
    for (const name of ['disabled', 'custom', 'missing']) {
      expect(cli('desktop', name).status).toBe(1);
    }
  });

  it('only suggests appropriate account names, without creating a database or executing the command', () => {
    seedAccounts();
    expect(complete('cx').filter((v) => !v.startsWith('-'))).toEqual(['work', 'custom']);
    expect(complete('ss', '--to')).toEqual(['work', 'other', 'custom']);
    expect(complete('ss', '--provider', 'codex', '-a')).toEqual(['work', 'disabled', 'system:codex']);
    expect(complete('use', 'claude').filter((v) => !v.startsWith('-'))).toEqual(['other']);
    expect(complete('rm', 'work')).not.toContain('work');
    expect(fs.existsSync(path.join(home, 'stats.sqlite'))).toBe(false);
    expect(complete('rm')).toContain('work');
    fs.writeFileSync(path.join(home, 'accounts.json'), '{');
    expect(complete('ss', '-a')).toEqual([]);
  });

  it('installs the Zsh hook once, supports custom provider names and preserves other settings', () => {
    seedAccounts();
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, '# existing config\n');
    expect(cli('alias', 'status').out).toContain('not installed');
    expect(cli('alias', 'install').status).toBe(0);
    expect(cli('alias', 'install').status).toBe(0);
    expect(fs.readFileSync(rc, 'utf8').match(/asx alias --shell/g)).toHaveLength(1);
    expect(cli('alias', 'status').out).toContain(': installed');
    expect(cli('alias', 'set', 'dx', 'codex', '--provider').status).toBe(0);
    expect(cli('alias', '--shell').out).toContain("alias dx='asx codex'");
    expect(cli('alias', 'set', 'acdx', 'work').status).toBe(1);
    expect(cli('alias', 'remove', 'dx').status).toBe(0);
    expect(cli('alias', '--shell').out).toContain("alias acdx='asx codex'");
    expect(cli('alias', 'uninstall').status).toBe(0);
    expect(fs.readFileSync(rc, 'utf8')).toBe('# existing config\n');
  });

  it('finds an inactive hook after the startup file stops sourcing .zshrc.local', () => {
    const rc = path.join(home, '.zshrc');
    const local = path.join(home, 'user', '.zshrc.local');
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(rc, 'source "$HOME/.zshrc.local"\n');
    expect(cli('alias', 'install').out).toContain(local);
    fs.writeFileSync(rc, '# updated\n');
    expect(cli('alias', 'status').out).toContain('Inactive hook');
    expect(cli('alias', 'uninstall').status).toBe(0);
    expect(fs.readFileSync(local, 'utf8')).toBe('');
  });

  it('shows config without writing when piped and edits both settings only on Enter', async () => {
    seedAccounts();
    const file = path.join(home, 'settings.json');
    const footer = path.join(home, 'profiles/codex/work/config.toml');
    expect(cli('config').out).toContain('permit      default');
    expect(cli('config').out).toContain('statusline  on');
    expect(fs.existsSync(file)).toBe(false);
    async function menu(...keys: string[]) {
      let output = '';
      let frame = '';
      const decoder = new TextDecoder();
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, 'cli.ts'), 'config'], {
        env: { ...process.env, ASX_HOME: home, HOME: path.join(home, 'user'), NO_COLOR: '1' },
        terminal: {
          data(tty, data) {
            const text = decoder.decode(data, { stream: true });
            output += text;
            frame += text;
            if (frame.includes('Esc/q cancel') && keys.length) {
              frame = '';
              tty.write(keys.shift()!);
            }
          },
        },
      });
      const timeout = setTimeout(() => child.kill('SIGKILL'), 3000);
      try {
        expect(await child.exited).toBe(0);
        expect(keys).toHaveLength(0);
        return output;
      } finally {
        clearTimeout(timeout);
        child.terminal?.close();
      }
    }
    const up = '\x1b[A', down = '\x1b[B', right = '\x1b[C', left = '\x1b[D';
    expect(await menu(left, down, right, '\x1b')).toContain('[bypass]');
    expect(fs.existsSync(file)).toBe(false);
    expect(await menu(right + down + left + '\r')).toContain('[off]');
    expect(cli('config', 'permit').out).toBe('auto');
    expect(cli('config', 'statusline').out).toBe('off');
    await menu(down, right, up, left, '\r');
    expect(cli('config', 'permit').out).toBe('default');
    expect(fs.readFileSync(footer, 'utf8')).toContain('asx-statusline');
    await menu(down, left, '\r');
    expect(fs.readFileSync(footer, 'utf8')).not.toContain('asx-statusline');
    await menu(down + down + down + right + down + right + '\r');
    expect(cli('config', 'sessions').out).toBe('shared');
    expect(cli('config', 'sessions', '-a', 'work').out).toBe('isolated');
    expect(complete('config', 'sessions', '-a')).toContain('work');
    expect(complete('config', 'sessions', '-a')).not.toContain('other');
  });

  it('installs on first launch, restores only managed settings and honors off', () => {
    seedAccounts();
    const profile = path.join(home, 'profiles/codex/work');
    fs.mkdirSync(profile, { recursive: true });
    const file = path.join(profile, 'config.toml');
    const original = '[tui.status_line_provider]\nserver = "custom"\ntool = "footer"\n[other]\nx = 1\n';
    fs.writeFileSync(file, original);
    fs.writeFileSync(path.join(home, 'codex'), '#!/bin/sh\necho "$ASX_ACCOUNT"\n', { mode: 0o755 });
    expect(cli('config', 'statusline').out).toBe('on');
    expect(complete('config', 'statusline').sort()).toEqual(['off', 'on']);
    expect(cli('codex', 'work').out).toBe('work');
    const installed = fs.readFileSync(file, 'utf8');
    const config = Bun.TOML.parse(installed) as any;
    expect(config.tui.status_line_provider.server).toBe('asx-statusline');
    const { command, args } = config.mcp_servers['asx-statusline'];
    const thread = { terminal_width: 100, model: { display_name: 'GPT-6.3-Astra', reasoning_level: 'medium' }, approval: { policy: 'never' }, permissions: { type: 'disabled' } };
    const request = { id: 1, method: 'resources/read', params: { uri: 'ui://asx-statusline/footer', _meta: { 'com.openai/codex-statusline-state': { thread } } } };
    const reply = Bun.spawnSync([command, ...args], { stdin: Buffer.from(JSON.stringify(request) + '\n') });
    const row = JSON.parse(JSON.parse(reply.stdout.toString()).result.contents[0].text);
    expect(row.props.wrap).toBe('nowrap');
    expect(row.children.every((node: any) => node.props.maxLines === 1)).toBe(true);
    expect(row.children.map((n: any) => n.children[0])).toEqual(['6.3 Astra (med)', '[bypass]', '│', 'ctx 0%', '│', '[asx] work']);
    expect(cli('config', 'statusline', 'on').out).toBe('on');
    expect(fs.readFileSync(file, 'utf8')).toBe(installed);
    fs.appendFileSync(file, '[added]\ny = 2\n');
    expect(cli('config', 'statusline', 'off').out).toBe('off');
    expect(cli('codex', 'work').status).toBe(0);
    expect(Bun.TOML.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...Bun.TOML.parse(original), added: { y: 2 } });
    expect(cli('config', 'statusline', 'bad').status).toBe(1);
    expect(cli('config', 'statusline').out).toBe('off');
  });

  it('keeps shared Claude links and restores the previous Claude and AGY commands', () => {
    seedAccounts();
    const accounts = path.join(home, 'accounts.json');
    const data = JSON.parse(fs.readFileSync(accounts, 'utf8'));
    data.accounts.push({ name: 'demo', provider: 'agy', kind: 'single_slot', addedAt: '2026-01-01' });
    fs.writeFileSync(accounts, JSON.stringify(data));
    const files = ['.claude', '.gemini/antigravity-cli'].map(folder => path.join(home, 'user', folder, 'settings.json'));
    const original = { statusLine: { type: 'command', command: 'custom' }, theme: 'dark' };
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(original));
    }
    const link = path.join(home, 'profiles/claude/other/settings.json');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(files[0]!, link);
    for (let i = 0; i < 2; i++) expect(cli('config', 'statusline', 'on').out).toBe('on');
    for (const file of files) {
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(config.theme).toBe('dark');
      const input = { context_window: { used_percentage: 35 }, cycle_mode: 'auto' };
      const result = Bun.spawnSync(['/bin/sh', '-c', config.statusLine.command], { stdin: Buffer.from(JSON.stringify(input)), env: { ASX_ACCOUNT: 'demo' } });
      expect(result.stdout.toString()).toContain('ctx 35%');
      expect(result.stdout.toString()).toContain('[auto]');
      expect(result.stdout.toString()).toContain('[asx] demo');
    }
    expect(cli('config', 'statusline', 'off').out).toBe('off');
    expect(fs.readlinkSync(link)).toBe(files[0]);
    for (const file of files) expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(original);
  });

  it('serves Codex MCP requests while Git is blocked and reuses the refreshed branch', async () => {
    const git = path.join(home, 'git');
    fs.writeFileSync(git, `#!/bin/sh
echo x >> calls
while [ ! -f ready ]; do /bin/sleep 0.01; done
echo '## test-branch'
`, { mode: 0o755 });
    const server = Bun.spawn([process.execPath, path.join(import.meta.dir, 'launcher/footer.js'), 'codex'], {
      env: { PATH: home }, stdin: 'pipe', stdout: 'pipe',
    });
    const reader = server.stdout.getReader();
    let buffer = '';
    async function request(id: number) {
      const thread = { cwd: id === -1 ? undefined : home, terminal_width: 100 };
      const params = { uri: 'ui://asx-statusline/footer', _meta: { 'com.openai/codex-statusline-state': { thread } } };
      server.stdin.write(JSON.stringify({ id, method: 'resources/read', params }) + '\n');
      server.stdin.flush();
      while (!buffer.includes('\n')) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Statusline exited');
        buffer += Buffer.from(value).toString();
      }
      const end = buffer.indexOf('\n');
      const reply = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      expect(reply.id).toBe(id);
      return reply.result.contents[0].text as string;
    }
    try {
      await request(-1); // Exclude process startup from the latency check.
      const start = performance.now();
      for (let i = 0; i < 3; i++) expect(await request(i)).toContain('ctx 0%');
      expect(performance.now() - start).toBeLessThan(300);
      fs.writeFileSync(path.join(home, 'ready'), '');
      let row = '';
      for (let i = 3; i < 65 && !row.includes('test-branch'); i++) {
        await Bun.sleep(10);
        row = await request(i);
      }
      expect(row).toContain('test-branch');
      expect(fs.readFileSync(path.join(home, 'calls'), 'utf8')).toBe('x\n');
    } finally {
      server.stdin.end();
      await server.exited;
    }
  });

  it('uses the Codex launch mode only before permission details are available', () => {
    const markers = path.join(home, '.asx-pids');
    fs.mkdirSync(markers);
    function mark(pid: number, bypass?: boolean) {
      fs.writeFileSync(path.join(markers, pid + '.pid'), pid + '\n' + JSON.stringify({ cwd: home, columns: 100, bypass }));
    }
    function line(overrides = {}) {
      const thread = { id: 'new', cwd: home, terminal_width: 100, approval: { policy: 'never' }, ...overrides };
      const params = { uri: 'ui://asx-statusline/footer', _meta: { 'com.openai/codex-statusline-state': { thread } } };
      const result = Bun.spawnSync([process.execPath, path.join(import.meta.dir, 'launcher/footer.js'), 'codex', home, 'demo'], {
        env: { CODEX_HOME: home }, stdin: Buffer.from(JSON.stringify({ id: 1, method: 'resources/read', params }) + '\n'),
      });
      return JSON.parse(result.stdout.toString()).result.contents[0].text as string;
    }
    mark(process.pid, true);
    mark(process.ppid);
    expect(line()).toContain('[bypass]');
    expect(line({ permissions: { type: 'managed' } })).toContain('[approval=never]');
    expect(line({ approval: { policy: 'never', reviewer: 'auto-review' } })).toContain('[auto]');
    expect(line({ approval: { policy: 'on-request' } })).not.toContain('[bypass]');
    mark(process.ppid, false);
    expect(line()).toContain('[approval=never]');
    mark(process.ppid, true);
    const db = new Database(path.join(home, 'state_5.sqlite'));
    db.exec(`
      CREATE TABLE threads(id TEXT, approval_mode TEXT, sandbox_policy TEXT);
      INSERT INTO threads VALUES ('new','never','{"type":"managed"}'), ('saved','never','{"type":"disabled"}');
    `);
    db.close();
    expect(line()).toContain('[approval=never]');
    mark(process.pid, false);
    expect(line({ id: 'saved' })).toContain('[bypass]');
  });

  it('keeps main visible at 80 columns and uses the matching Codex launcher width without a TTY', () => {
    const cwd = path.join(home, 'example');
    const markers = path.join(home, '.asx-pids');
    fs.mkdirSync(cwd);
    fs.mkdirSync(markers);
    // Keep the real Git binary, but prevent stty from reading the test runner's terminal.
    fs.symlinkSync(Bun.which('git')!, path.join(home, 'git'));
    expect(Bun.spawnSync(['git', 'init', '--initial-branch=main', cwd]).exitCode).toBe(0);
    fs.writeFileSync(path.join(cwd, 'sample'), 'test');
    expect(Bun.spawnSync(['git', 'add', 'sample'], { cwd }).exitCode).toBe(0);
    function line(terminal_width?: number) {
      const thread = { cwd, terminal_width, model: { id: 'gpt-6.3-astra', effort: 'medium' },
        approval: { policy: 'never' }, usage: { context: { used_percentage: 52 } } };
      const params = { uri: 'ui://asx-statusline/footer', _meta: { 'com.openai/codex-statusline-state': { thread } } };
      const result = Bun.spawnSync([process.execPath, path.join(import.meta.dir, 'launcher/footer.js'), 'codex', home, 'demo.work'], {
        env: { PATH: home, COLUMNS: '80' }, stdin: Buffer.from(JSON.stringify({ id: 1, method: 'resources/read', params }) + '\n'),
      });
      const row = JSON.parse(JSON.parse(result.stdout.toString()).result.contents[0].text);
      return row.children.map((node: any) => node.children[0]).join(' ') as string;
    }
    const short = line(80);
    expect(short).toContain('example (main*)');
    expect(short).toContain('[approval=never]');
    expect(short).toContain('[asx] demo.work');
    expect(Bun.stringWidth(short)).toBeLessThanOrEqual(76);
    expect(Bun.spawnSync(['git', 'symbolic-ref', 'HEAD', 'refs/heads/feature/full-branch-name'], { cwd }).exitCode).toBe(0);
    const marker = path.join(markers, process.pid + '.pid');
    fs.writeFileSync(marker, process.pid + '\n' + JSON.stringify({ cwd, columns: 177 }));
    expect(line()).toContain('example (feature/full-branch-name*) │ 6.3 Astra');
    expect(Bun.stringWidth(line(80))).toBeLessThanOrEqual(76);
    fs.writeFileSync(marker, process.pid + '\n' + JSON.stringify({ cwd: home, columns: 177 }));
    expect(Bun.stringWidth(line())).toBeLessThanOrEqual(76);
  });

  it('caps branch names at 30 characters and shortens them before dropping them', () => {
    const cwd = path.join(home, 'repo');
    const init = Bun.spawnSync(['git', 'init', '--initial-branch=feature/\u2028long-branch-for-testing-limit', cwd]);
    expect(init.exitCode).toBe(0);
    function line(width: number, effort: string) {
      const result = Bun.spawnSync([process.execPath, path.join(import.meta.dir, 'launcher/footer.js'), 'agy'], {
        stdin: Buffer.from(JSON.stringify({ cwd, model: { id: 'gpt-6.3-astra', effort }, terminal_width: width })),
        env: { PATH: process.env.PATH, ASX_ACCOUNT: 'demo' },
      });
      return Bun.stripANSI(result.stdout.toString()).trim();
    }
    const wide = line(100, 'xhigh');
    expect(wide).toBe('repo (feature/long-branch-for-testi…) │ 6.3 Astra (xhi) │ ctx 0% │ [asx] demo');
    const narrow = line(Bun.stringWidth(wide) - 13, 'high');
    expect(narrow).toBe('repo (feature/long-b…) │ 6.3 Astra (hig) │ ctx 0% │ [asx] demo');
    const exact = 'feature/' + 'a'.repeat(22);
    expect(Bun.spawnSync(['git', 'symbolic-ref', 'HEAD', 'refs/heads/' + exact], { cwd }).exitCode).toBe(0);
    expect(line(100, 'low')).toContain('(' + exact + ') │ 6.3 Astra (low)');
  });

  it('keeps shortened model names on one line', () => {
    const result = Bun.spawnSync([process.execPath, path.join(import.meta.dir, 'launcher/footer.js'), 'claude'], {
      stdin: Buffer.from(JSON.stringify({ model: { display_name: 'foo\nbar', effort: 'medium' } })),
      env: { COLUMNS: '14' },
    });
    expect(Bun.stripANSI(result.stdout.toString()).trim()).toBe('foobar 0%');
  });

  it('fits Claude and AGY statuslines to narrow terminals including wide characters', () => {
    seedAccounts();
    expect(cli('config', 'statusline', 'on').status).toBe(0);
    for (const harness of ['claude', 'agy']) {
      for (const width of [24, 40, 56, 100]) {
        const input = {
          model: { display_name: '한글 모델 (medium)' },
          agent_state: 'working', cwd: '/missing/매우 긴 프로젝트 이름', cycle_mode: 'auto',
          terminal_width: harness === 'agy' ? width : undefined,
          context_window: { used_percentage: 82 },
        };
        const result = Bun.spawnSync([process.execPath, path.join(home, 'statusline.js'), harness], {
          stdin: Buffer.from(JSON.stringify(input)),
          env: { COLUMNS: harness === 'claude' ? String(width) : '120', ASX_ACCOUNT: 'demo' },
        });
        const line = Bun.stripANSI(result.stdout.toString()).trim();
        expect(line).toContain('82%');
        expect(line).not.toContain('\n');
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width - (harness === 'agy' ? 2 : 4));
        if (width >= 40) expect(line).toContain('demo');
        if (width >= 100) expect(line).toContain('working');
      }
    }
  });

  it('links a new shared Claude home and persists off even when restoration needs a retry', () => {
    seedAccounts();
    const file = path.join(home, 'user/.claude/settings.json');
    const link = path.join(home, 'profiles/claude/other/settings.json');
    expect(cli('config', 'statusline', 'on').status).toBe(0);
    expect(fs.readlinkSync(link)).toBe(file);
    const installed = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '{');
    expect(cli('config', 'statusline', 'off').status).toBe(1);
    expect(cli('config', 'statusline').out).toBe('off');
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
    fs.writeFileSync(file, installed);
    expect(cli('config', 'statusline', 'off').status).toBe(0);
    fs.writeFileSync(file, JSON.stringify({ theme: 'light' }));
    expect(JSON.parse(fs.readFileSync(link, 'utf8'))).toEqual({ theme: 'light' });
  });

  it('stores the global permit mode and respects one-shot launch overrides', () => {
    seedAccounts();
    fs.writeFileSync(path.join(home, 'codex'), '#!/bin/sh\necho "$*"\n', { mode: 0o755 });
    expect(cli('config', 'permit').out).toBe('default');
    expect(fs.existsSync(path.join(home, 'settings.json'))).toBe(false);
    expect(cli('config', 'permit', 'bypass').out).toBe('bypass');
    expect(cli('config', 'permit').out).toBe('bypass');
    fs.writeFileSync(path.join(home, 'claude'), '#!/bin/sh\necho "$*"\n', { mode: 0o755 });
    expect(cli('claude', 'other', 'hi').out).toBe('--dangerously-skip-permissions hi');
    expect(cli('alias', 'set', 'wx', 'work').status).toBe(0);
    expect(cli('@wx', 'exec', 'hi').out).toBe('--yolo exec hi');
    expect(cli('codex', '--no-bypass', 'work', 'exec').out).toBe('exec');
    expect(cli('@wx', '--no-bypass', 'exec').out).toBe('exec');
    expect(cli('cx', 'wor', '--auto', 'exec').out).toBe('--approve-for-me exec');
    expect(cli('codex', 'work', 'exec').out).toBe('--yolo exec');
    expect(cli('config', 'permit', 'auto').out).toBe('auto');
    expect(cli('config', 'permit', 'on').status).toBe(1);
    expect(cli('config', 'permit').out).toBe('auto');
    expect(cli('@wx', 'exec').out).toBe('--approve-for-me exec');
    expect(cli('config', 'permit', 'default').out).toBe('default');
    expect(cli('codex', 'work', 'exec').out).toBe('exec');
    expect(cli('codex', '-b', 'work', 'exec').out).toBe('--yolo exec');
    expect(complete('config', 'permit').sort()).toEqual(['auto', 'bypass', 'default']);
  });

  it('reserves the account name during login against concurrent alias creation', () => {
    seedAccounts();
    const lock = path.join(home, 'locks/registration-pending.lock');
    fs.mkdirSync(lock, { recursive: true });
    expect(cli('alias', 'set', 'pending', 'work').status).toBe(1);
    fs.rmdirSync(lock);
    expect(cli('alias', 'set', 'pending', 'work').status).toBe(0);
  });

  it('resolves scoped launch prefixes and account aliases while preserving harness arguments', () => {
    seedAccounts();
    fs.writeFileSync(path.join(home, 'codex'), '#!/bin/sh\necho "$CODEX_HOME|$*"\n', { mode: 0o755 });
    const expected = path.join(home, 'profiles/codex/work');
    expect(cli('alias', 'set', 'wx', 'work').status).toBe(0);
    expect(cli('login', 'codex', 'wx').err).toContain('already in use');
    expect(fs.existsSync(path.join(home, 'profiles/codex/wx'))).toBe(false);
    expect(cli('alias').out).toContain('wx -> asx codex work');
    expect(cli('alias', '--shell').out).toContain("alias acdx='asx codex'");
    expect(cli('alias', '--shell').out).toContain("alias acld='asx claude'");
    expect(cli('alias', '--shell').out).toContain("alias aagy='asx agy'");
    expect(cli('alias', '--shell').out).toContain("alias wx='asx @wx'");
    expect(complete('cx')).toContain('wx');
    expect(complete('cl')).not.toContain('wx');
    expect(cli('cx', 'wx', '-b', 'exec', 'hello world').out).toBe(expected + '|--yolo exec hello world');
    expect(cli('@wx', '--auto').out).toBe(expected + '|--approve-for-me');
    expect(cli('codex', 'wo', 'resume').out).toBe(expected + '|resume');
    expect(cli('codex', 'exec', 'hello').out).toBe(expected + '|exec hello');
    expect(cli('claude', 'wx').status).toBe(1);
    expect(cli('alias', 'set', 'wx', 'other').status).toBe(1);
    expect(cli('alias', 'set', 'other', 'work').status).toBe(1);
    expect(cli('alias', 'set', 'acdx', 'work').status).toBe(1);
    expect(cli('alias', 'set', 'bad;word', 'work').status).toBe(1);
    expect(cli('alias', 'remove', 'wx').status).toBe(0);
    expect(cli('@wx').status).toBe(1);
  });

  it('auto-selects only eligible accounts, respects prefixes and keeps approval independent', () => {
    seedAccounts();
    const file = path.join(home, 'accounts.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.accounts.push({ ...data.accounts[0], name: 'team-a', priority: 1 });
    data.accounts.push({ ...data.accounts[0], name: 'team-b' });
    fs.writeFileSync(file, JSON.stringify(data));
    fs.writeFileSync(path.join(home, 'codex'), '#!/bin/sh\necho "$ASX_ACCOUNT|$*"\n', { mode: 0o755 });
    const db = new StatsDb(path.join(home, 'stats.sqlite'));
    try {
      for (const [name, usedPct] of Object.entries({ work: 10, 'team-a': 55, 'team-b': 22, disabled: 0 })) {
        db.replaceQuotas(name, 'codex', [
          { windowLabel: '7d', usedPct, resetsAt: null, windowStart: null, fetchedAt: Date.now() },
        ]);
      }
    } finally {
      db.close();
    }
    expect(cli('codex', '-o', 'exec', 'hi').out).toBe('work|exec hi');
    expect(cli('cx', '-o', 'team').out).toBe('team-b|');
    expect(cli('cx', '--auto', '-o', 'team').out).toBe('team-b|--approve-for-me');
    expect(cli('cx', 'team', '-o', '-b', 'exec').out).toBe('team-b|--yolo exec');
    expect(cli('cx', '-o', 'team-a', 'exec').out).toBe('team-a|exec');
    expect(cli('cx', '-o', 'disabled').status).toBe(1);
    for (const policy of ['never', 'on-request']) {
      expect(cli('cx', 'work', '-a', policy).out).toBe('work|-a ' + policy);
    }
    expect(cli('cx', '-o', 'exec', '--auto').out).toBe('work|exec --auto');
    expect(cli('config', 'permit', 'auto').status).toBe(0);
    expect(cli('cx', '-o', 'exec').out).toBe('work|--approve-for-me exec');
    expect(complete('cx', 'exec')).toEqual([]);
    expect(complete('cx', 'team')).toContain('-o');
    expect(complete('cx', '-o')).toContain('--bypass');
    expect(complete('cx', '-b')).toContain('-o');
    expect(complete('cx', '-o')).not.toContain('-o');
    expect(complete('cx', '--auto')).toContain('-o');
  });

  it('only matches eligible accounts and stops on ambiguous prefixes', () => {
    seedAccounts();
    const file = path.join(home, 'accounts.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const name of ['work-two', 'work-three']) data.accounts.push({ ...data.accounts[0], name });
    data.accounts.push({ ...data.accounts[1], name: 'work-claude' });
    fs.writeFileSync(file, JSON.stringify(data));
    fs.writeFileSync(path.join(home, 'codex'), '#!/bin/sh\necho "$CODEX_HOME"\n', { mode: 0o755 });
    const ambiguous = cli('codex', 'work-t');
    expect(ambiguous.status).toBe(1);
    expect(ambiguous.err).toContain('work-two, work-three');
    expect(cli('codex', 'work').out).toBe(path.join(home, 'profiles/codex/work'));
    expect(cli('codex', 'work-th').out).toBe(path.join(home, 'profiles/codex/work-three'));
  });

  it('generates scripts for each advertised shell', () => {
    for (const shell of ['bash', 'zsh', 'fish']) {
      expect(cli('completion', shell).out).toContain('asx __complete');
    }
    expect(cli('completion', 'unknown').status).toBe(1);
  });

  it('preserves filters, body matches and JSON through ss and search, and resolves old IDs', () => {
    seedAccounts();
    const db = new StatsDb(path.join(home, 'stats.sqlite'));
    const record = {
      accountName: 'work', sessionId: 'old-id', provider: 'codex', cwd: home, projectName: 'demo',
      title: 'title', firstPrompt: 'start', startedAt: 1, updatedAt: 1, messageCount: 1, filePath: '',
    };
    db.db.transaction(() => {
      db.upsertSession(record, 'original content');
      db.upsertSession(record, 'unique phrase only in the body');
      db.upsertSession(record, 'another unique phrase');
      for (let i = 0; i < 205; i++) {
        db.upsertSession({ ...record, sessionId: 'recent-' + i, updatedAt: i + 2 }, 'more content');
      }
    })();
    db.close();
    const args = ['unique', 'phr', '-a', 'work', '-p', 'codex', '--project', 'dem', '--json'];
    const result = cli('sessions', ...args);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject([{ sessionId: 'old-id', messageCount: 3 }]);
    expect(result.out).toContain('[unique]');
    const across = cli('ss', 'original', 'unique', '--json');
    expect(JSON.parse(across.out)).toMatchObject([{ sessionId: 'old-id' }]);
    expect(cli('ss', 'original', 'more', '--json').out).toBe('[]');
    for (const alias of ['ss', 'search']) expect(cli(alias, ...args)).toEqual(result);
    expect(cli('ss', 'unique', '-p', 'claude', '--json').out).toBe('[]');
    expect(cli('ss', '-r', 'recent-').err).toContain('Multiple sessions');
    expect(cli('ss', '-r', 'missing').status).toBe(1);
    expect(cli('ss', '--to', 'work').err).toContain('needs --resume');
    expect(cli('ss', '-n', '0').status).toBe(1);
    fs.writeFileSync(path.join(home, 'codex'), '#!/bin/sh\necho "$@"\n', { mode: 0o700 });
    expect(cli('ss', '-r', 'old-id').out).toContain('resume old-id');
    expect(cli('ss', 'unique', '-a', 'work', '-r', 'old-').out).toContain('resume old-id');
    expect(cli('ss', '-r', 'recent-1').out).toContain('resume recent-1');
  });
});

describe('usage commands', () => {
  function seedUsage() {
    seedAccounts();
    const db = new StatsDb(path.join(home, 'stats.sqlite'));
    const window = { usedPct: 25, resetsAt: null, windowStart: null, fetchedAt: Date.now() - 1000 };
    db.replaceQuotas('work', 'codex', ['5h', '7d', 'credits $20'].map((windowLabel) => ({ ...window, windowLabel })));
    db.replaceQuotas('other', 'claude', [{ ...window, windowLabel: '5h' }]);
    db.close();
  }

  it('completes nested usage aliases and typed values without starting services', () => {
    seedAccounts();
    expect(complete()).toContain('restart');
    expect(complete('u')).toEqual(expect.arrayContaining(['c', 'chart', 'h', 'history', 'live', 'l', 'cx', 'work']));
    expect(complete('u', 'c', 'cx')).toContain('--live');
    expect(complete('u', 'c')).toContain('--cost');
    expect(complete('u', 'c', '--cost')).not.toContain('--live');
    expect(complete('u', 'c', '--live')).not.toContain('--cost');
    expect(complete('u', 'c', '--cost', '-a')).toContain('system:claude');
    expect(complete('stats', 'chart')).toContain('--cost');
    expect(complete('u', 'c', '--window')).toContain('7d');
    expect(complete('u', 'h', '-p', 'cl', '-a')).toEqual(['other']);
    expect(complete('u', 'h', '-p', 'cl,cx', '-a')).toEqual(expect.arrayContaining(['other', 'work']));
    expect(complete('u', '-a', 'work')).toContain('--account');
    expect(complete('u', 'work')).toContain('other');
    expect(complete('u', 'work')).not.toContain('work');
    expect(complete('u', 'work', 'h')).not.toContain('--legacy-db');
    expect(complete('u', 'cx,cl')).not.toContain('cx');
    expect(complete('u', 'cx,cl')).not.toContain('cl');
    expect(complete('u', '-a', 'work', '-a')).not.toContain('work');
    expect(complete('u', 'c', '--to')).toEqual([]);
    expect(complete('u', '--full')).not.toContain('--compact');
    expect(complete('u', 'c', '-l')).not.toContain('--legacy-db');
    const offline = complete('u', 'c', '--legacy-db', 'archive');
    for (const flag of ['--refresh', '--force', '--live']) expect(offline).not.toContain(flag);
    expect(fs.existsSync(path.join(home, 'stats.sqlite'))).toBe(false);
  });

  it('keeps snapshots and chart aliases non-interactive in a pipe', () => {
    seedUsage();
    for (const command of ['usage', 'u']) {
      const table = cli(command, 'work');
      expect(table.status).toBe(0);
      expect(table.out).toStartWith('┌');
      expect(table.out).not.toContain('\x1b');
      expect(table.out).toMatch(/Account.*Provider.*Usage/);
      expect(table.out).toContain('█████' + '░'.repeat(15));
      expect(table.out).toContain('credits');
      expect(table.out).toContain('$20');
      expect(table.out).not.toContain(' vs ');
    }
    const compact = cli('u', 'work', '--compact');
    expect(compact.status).toBe(0);
    expect(compact.out).toMatch(/work.*5h.*7d/);
    expect(compact.out).not.toContain('credits');
    expect(cli('u', 'work', '--full').out).toContain('$20');
    expect(cli('u', 'cx').out).not.toContain('other');
    expect(cli('u', 'cl', '--json').out).toContain('other');
    for (const args of [['u', 'c'], ['u', 'c', '--live'], ['usage', 'chart', '-l'],
      ['u', '-l'], ['u', 'l'], ['usage', 'live'], ['u', '--live']]) {
      const r = cli(...args);
      expect(r.status).toBe(0);
      expect(r.out).not.toContain('\x1b');
      expect(r.out).toContain('work 25.0%(7d)');
      expect(r.out).toContain('other 25.0%(5h)');
    }
    expect(cli('u', 'live', '-i', '5', '--no-chart').out).not.toContain('work 25.0%(7d)');
    expect(cli('u', 'live', '-i', '5', '--no-chart').out).not.toContain('usage %');
    expect(JSON.parse(cli('u', 'c', 'cx', '-l', '--json').out)).toMatchObject([{ account: 'work', label: '7d' }]);
    expect(JSON.parse(cli('u', 'h', 'work', '-w', '5h', '--from', '7d', '-n', '1', '--json').out))
      .toMatchObject([{ account: 'work', label: '5h', pct: 25 }]);
    expect(cli('u', 'c', 'no-such-account').status).toBe(1);
    expect(cli('u', 'h', '--from', '1h', '--to', '2h').status).toBe(1);
    expect(cli('u', 'c', '--height', 'huge').status).toBe(1);

    // Multi-account, repeated/comma options, and prefix/partial/glob matching
    for (const args of [
      ['u', 'work', 'other'],
      ['u', 'work,other'],
      ['u', '-a', 'work', '-a', 'other'],
      ['u', '-a', 'work,other'],
      ['u', 'wo', 'ot'],
      ['u', '-a', 'w*,*th*'],
    ]) {
      const r = cli(...args, '--json');
      expect(r.status).toBe(0);
      const names = JSON.parse(r.out).map((row: any) => row.accountName).sort();
      expect(names).toEqual(['other', 'work']);
    }
    for (const args of [['u', '-p', 'cx,cl'], ['u', '-p', 'cx', '-p', 'cl'], ['u', 'cx', 'cl']]) {
      const r = cli(...args, '--json');
      expect(r.status).toBe(0);
      const names = JSON.parse(r.out).map((row: any) => row.accountName).sort();
      expect(names).toEqual(['disabled', 'other', 'work']);
    }
    expect(JSON.parse(cli('u', 'c', '-a', 'wo', '-a', 'th', '--json').out).map((s: any) => s.account)).toEqual(['other', 'work']);
    expect(JSON.parse(cli('u', 'c', '-p', 'cx', '-a', 'wo', '--json').out).map((s: any) => s.account)).toEqual(['work']);
    expect(cli('u', 'c', '--image').out).toStartWith('\x1b_Ga=T,f=100,');
    expect(cli('u', 'c', '--image', '--no-values').out).toStartWith('\x1b_Ga=T,f=100,');
    expect(cli('u', 'c', '--no-image').out).toContain('work 25.0%(7d)');
    expect(cli('u', 'c', '--no-image', '--estimate').out).toContain('[est: linear]');
    expect(cli('u', 'c', '--no-image', '--estimate', 'work').out).toContain('[est: work 10-19]');
    expect(cli('u', 'c', '--no-image', '--estimate', 'simple').out).toContain('[est: simple]');
    expect(cli('u', 'c', '--no-image', '--estimate', 'text').out).toContain('[est: text]');
    // Bare --estimate before positional target or subcommand must not swallow them
    expect(cli('u', 'c', '--no-image', '--estimate', 'other').out).toContain('other 25.0%(5h)');
    expect(cli('u', '--estimate', 'c', '--no-image').out).toContain('[est: linear]');
    expect(cli('u', 'c', '--estimate=bogus').status).toBe(1);
    const estComp = complete('u', 'c', '--estimate');
    expect(estComp).toContain('linear');
    expect(estComp).toContain('work');
    expect(estComp).toContain('simple');
    expect(estComp).toContain('text');
    expect(estComp).toContain('--from');
    expect(complete('u', 'c', '--json')).not.toContain('--estimate');
    expect(JSON.parse(cli('u', 'cl', 'work', '--json').out).map((row: any) => row.accountName).sort()).toEqual(['other', 'work']);
    expect(JSON.parse(cli('u', '-p', 'cx', 'c', '-p', 'cl', '--json').out).map((s: any) => s.account)).toEqual(['other', 'work']);
    const excluded = cli('u', '-p', 'cl', '-a', 'work');
    expect(excluded.status).toBe(1);
    expect(excluded.err).toContain('in provider claude');
    for (const bad of [['u', '-a', ''], ['u', '-a', ','], ['u', '-p', ','], ['u', ',']]) {
      expect(cli(...bad).status).toBe(1);
    }
  });

  it('reads the original v1 usage_history schema without migrating unrelated tables', () => {
    const legacy = path.join(home, 'legacy.sqlite');
    const db = new Database(legacy);
    db.exec("CREATE TABLE requests (account TEXT); CREATE TABLE usage_history(id INTEGER PRIMARY KEY, ts INTEGER, account TEXT, provider TEXT, label TEXT, used REAL, limit_value REAL, pct REAL, resets_at TEXT)");
    const ts = Date.now();
    db.query("INSERT INTO usage_history VALUES(1, ?, 'old', 'codex', '7d', 1, 4, 25, NULL)").run(ts);
    db.query("INSERT INTO usage_history VALUES(2, ?, 'old-2', 'codex', '5h', 2, 4, 50, NULL)").run(ts);
    db.close();
    const before = fs.readFileSync(legacy);
    expect(cli('u', 'h', 'old', '--legacy-db', legacy).out).toContain('25.0%');
    expect(cli('u', 'h', 'old', '-w', '5h', '--legacy-db', legacy).out).not.toContain('old-2');
    expect(cli('u', 'h', 'o*', '--legacy-db', legacy).out).toContain('50.0%');
    expect(cli('u', '-l', 'h', '--legacy-db', legacy).status).toBe(0);
    expect(cli('u', 'c', '--legacy-db', legacy).out).toContain('old 25.0%(7d)');
    expect(cli('u', 'c', '--legacy-db', legacy, '-r').status).toBe(1);
    expect(fs.readFileSync(legacy)).toEqual(before);
    expect(fs.existsSync(path.join(home, 'stats.sqlite'))).toBe(false);
  });
});
