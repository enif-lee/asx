import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe.skipIf(process.platform !== 'linux')('Linux service commands', () => {
  let home: string;
  let unit: string;
  let pidFile: string;
  let env: NodeJS.ProcessEnv;

  function cli(...args: string[]) {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, '../cli.ts'), ...args], {
      env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    });
    return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      .then(([code, out, err]) => ({ code, out, err }));
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'asx service '));
    unit = path.join(home, 'systemd/user/asx-daemon.service');
    pidFile = path.join(home, 'daemon.pid');
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ daemonPort: server.port }));
    server.stop(true);
    env = { ...process.env, HOME: home, ASX_HOME: home, XDG_CONFIG_HOME: home, PATH: home,
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + home + '/bus', NO_COLOR: '1', DISPLAY: '', WAYLAND_DISPLAY: '' };
  });

  afterEach(async () => {
    if (fs.existsSync(pidFile)) await cli('stop');
    fs.rmSync(home, { recursive: true, force: true });
  });

  function systemctl() {
    fs.writeFileSync(path.join(home, 'systemctl'), `#!/bin/sh
[ "$1" = --user ] || exit 2
echo "$@" >> "$HOME/calls"
[ "$2" != "$FAIL" ] || exit 1
if [ "$2" = show ]; then
  if [ "$3" = asx-daemon.service ]; then
    echo "ActiveState=$ACTIVE"
    echo "UnitFileState=$ENABLED"
  else
    echo 255
  fi
fi
`, { mode: 0o755 });
  }

  it('starts once, reports the matching PID and API, restarts and stops without systemctl', async () => {
    const installed = await cli('svc', 'install');
    expect(installed.code).toBe(0);
    expect(installed.out).toContain('no automatic startup');
    expect(fs.existsSync(unit)).toBe(false);
    const first = fs.readFileSync(pidFile, 'utf8').trim();
    expect((await cli('start')).code).toBe(0);
    const status = await cli('status');
    expect(status.out).toContain(`running (PID ${first})`);
    expect(status.out).toContain('(healthy)');
    expect(status.out).toContain('not installed');
    expect(status.out).not.toContain('Tray:');
    expect((await cli('restart')).code).toBe(0);
    expect(fs.readFileSync(pidFile, 'utf8').trim()).not.toBe(first);
    expect((await cli('svc', 'stop')).code).toBe(0);
    expect(fs.existsSync(pidFile)).toBe(false);
    expect((await cli('svc', 'status')).out).toContain('stopped');
    expect(fs.readFileSync(path.join(home, 'logs/daemon.log'), 'utf8').match(/received SIGTERM/g)).toHaveLength(2);
  });

  it('serializes concurrent starts with a stale PID and an inaccessible user bus', async () => {
    systemctl();
    env.FAIL = 'show';
    fs.writeFileSync(pidFile, '2147483647');
    const starts = await Promise.all([cli('start'), cli('svc', 'start')]);
    expect(starts.map(r => r.code)).toEqual([0, 0]);
    expect(fs.readFileSync(path.join(home, 'logs/daemon.log'), 'utf8').match(/listening on/g)).toHaveLength(1);
    expect((await cli('svc', 'uninstall')).code).toBe(0);
    expect(fs.existsSync(pidFile)).toBe(false);
  });

  it('does not signal an unrelated live PID, trust other HTTP services or claim a failed start', async () => {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0,
      fetch: () => Response.json({ status: 'ok', service: 'other', pid: process.pid }),
    });
    try {
      fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ daemonPort: server.port }));
      fs.writeFileSync(pidFile, String(process.pid));
      const status = await cli('status');
      expect(status.out).toContain('stopped');
      expect(status.out).not.toContain('(healthy)');
      expect((await cli('stop')).err).toContain('unverified PID');
      fs.unlinkSync(pidFile);
      const start = await cli('start');
      expect(start.code).toBe(1);
      expect(start.err).toContain('daemon.log');
      expect(fs.existsSync(pidFile)).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  it('keeps process state separate from an HTTP response with the wrong identity', async () => {
    expect((await cli('start')).code).toBe(0);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    let response = { status: 'ok', service: 'other', pid };
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json(response) });
    try {
      fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ daemonPort: server.port }));
      const status = await cli('status');
      expect(status.out).toContain(`running (PID ${pid})`);
      expect(status.out).not.toContain('(healthy)');
      response = { status: 'ok', service: 'asx-gateway', pid: process.pid };
      expect((await cli('status')).out).not.toContain('(healthy)');
      expect((await cli('svc', 'restart')).code).toBe(1);
      expect(fs.existsSync(pidFile)).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  it('rejects another home’s daemon and does not remove a newer PID on shutdown', async () => {
    const owner = home;
    expect((await cli('start')).code).toBe(0);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    const other = path.join(home, 'other');
    fs.mkdirSync(other);
    fs.copyFileSync(pidFile, path.join(other, 'daemon.pid'));
    fs.copyFileSync(path.join(home, 'settings.json'), path.join(other, 'settings.json'));
    env.ASX_HOME = other;
    try {
      const status = await cli('status');
      expect(status.out).toContain('stopped');
      expect(status.out).not.toContain('(healthy)');
      expect((await cli('stop')).err).toContain('unverified PID');
    } finally {
      env.ASX_HOME = owner;
    }
    expect((await cli('status')).out).toContain('(healthy)');
    fs.writeFileSync(pidFile, String(process.pid));
    process.kill(pid, 'SIGTERM');
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && fs.existsSync(`/proc/${pid}/exe`)) await Bun.sleep(20);
    expect(fs.existsSync(`/proc/${pid}/exe`)).toBe(false);
    expect(fs.readFileSync(pidFile, 'utf8')).toBe(String(process.pid));
    fs.unlinkSync(pidFile);
  });

  it('does not signal a same-named script in an unrelated project', async () => {
    const script = path.join(home, 'daemon-entry.ts');
    fs.writeFileSync(script, 'setInterval(() => {}, 1000)');
    const unrelated = Bun.spawn([process.execPath, 'run', script], { env });
    try {
      fs.writeFileSync(pidFile, String(unrelated.pid));
      expect((await cli('stop')).err).toContain('unverified PID');
      expect(unrelated.exitCode).toBeNull();
    } finally {
      unrelated.kill();
      await unrelated.exited;
    }
  });

  it('keeps other homes and symlinked user units intact', async () => {
    systemctl();
    expect((await cli('svc', 'install')).code).toBe(0);
    const original = fs.readFileSync(unit, 'utf8');
    env.ASX_HOME = path.join(home, 'another');
    env.ACTIVE = 'active';
    env.ENABLED = 'enabled';
    expect((await cli('status')).out).toContain('stopped');
    expect((await cli('stop')).code).toBe(0);
    expect(fs.readFileSync(path.join(home, 'calls'), 'utf8')).not.toContain('--user stop');
    for (const action of ['install', 'uninstall']) {
      expect((await cli('svc', action)).err).toContain('different ASX_HOME');
    }
    expect(fs.readFileSync(unit, 'utf8')).toBe(original);
    env.ASX_HOME = home;
    fs.renameSync(unit, unit + '.original');
    fs.symlinkSync(unit + '.original', unit);
    expect((await cli('svc', 'install')).err).toContain('symlink');
    expect(fs.lstatSync(unit).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(unit, 'utf8')).toBe(original);
  });

  it('uses systemd for registration and service operations and propagates uninstall failures', async () => {
    systemctl();
    expect((await cli('svc', 'install')).code).toBe(0);
    expect(fs.readFileSync(unit, 'utf8')).toContain(`Environment="ASX_HOME=${home}"`);
    env.ACTIVE = 'active';
    env.ENABLED = 'enabled';
    const status = await cli('svc', 'status');
    expect(status.out).toContain('Service:   installed');
    expect(status.out).toContain('State:     running');
    expect(status.out).not.toContain('(healthy)');
    for (const action of ['stop', 'start', 'restart']) expect((await cli(action)).code).toBe(0);
    const calls = fs.readFileSync(path.join(home, 'calls'), 'utf8');
    for (const command of ['enable --now', 'stop', 'start', 'restart']) {
      expect(calls).toContain(`--user ${command} asx-daemon.service`);
    }
    env.FAIL = 'disable';
    expect((await cli('svc', 'uninstall')).code).toBe(1);
    expect(fs.existsSync(unit)).toBe(true);
    delete env.FAIL;
    expect((await cli('svc', 'uninstall')).code).toBe(0);
    expect(fs.existsSync(unit)).toBe(false);
  });

  it('rolls back a new unit on reload failure and preserves an existing unit on failed reinstallation', async () => {
    systemctl();
    env.FAIL = 'daemon-reload';
    expect((await cli('svc', 'install')).code).toBe(1);
    expect(fs.existsSync(unit)).toBe(false);
    fs.writeFileSync(unit, '# original', { mode: 0o600 });
    env.FAIL = 'enable';
    expect((await cli('svc', 'install')).code).toBe(1);
    expect(fs.readFileSync(unit, 'utf8')).toBe('# original');
    expect(fs.statSync(unit).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(home, 'calls'), 'utf8')).toContain('--user disable asx-daemon.service');
    expect((await cli('svc', 'status')).out).toContain('not installed');
    env.FAIL = 'show';
    expect((await cli('svc', 'status')).out).toContain('Service:   unknown');
    expect((await cli('svc', 'uninstall')).code).toBe(1);
    expect(fs.readFileSync(unit, 'utf8')).toBe('# original');
  });
});
