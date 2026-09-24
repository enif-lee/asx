import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setupAgentProxyEnv, getAgentBinary, planHostAgentLaunch, resolveCursorAgentLocal, cursorAgentLocalInstallUrl, CURSOR_AGENT_LOCAL_HINT } from './launch.js';

describe('Gateway Proxy Environment Launcher', () => {
  it('correctly maps agent binaries', () => {
    expect(getAgentBinary('claude')).toBe('claude');
    expect(getAgentBinary('claude-code')).toBe('claude');
    expect(getAgentBinary('codex')).toBe('codex');
    expect(getAgentBinary('agy')).toBe('agy');
    expect(getAgentBinary('gemini')).toBe('agy');
    expect(getAgentBinary('devin')).toBe('devin');
    // Resolved to an absolute path when agent-local is installed on the host.
    expect(path.basename(getAgentBinary('cursor', {}))).toBe('agent-local');
  });

  it('resolves agent-local from ASX_CURSOR_AGENT_LOCAL and injects --model', async () => {
    const dummy = path.join(os.tmpdir(), `asx-agent-local-${Date.now()}`);
    fs.writeFileSync(dummy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const prev = process.env.ASX_CURSOR_AGENT_LOCAL;
    process.env.ASX_CURSOR_AGENT_LOCAL = dummy;
    try {
      expect(resolveCursorAgentLocal({ ASX_CURSOR_AGENT_LOCAL: dummy })).toBe(dummy);
      expect(resolveCursorAgentLocal({ AGENT_LOCAL_COMMAND: dummy })).toBe(dummy);
      const plan = await planHostAgentLaunch('personal.codex', 'cursor', [], {
        gatewayUrl: 'http://127.0.0.1:8080',
      });
      expect(plan.command).toBe(dummy);
      expect(plan.args[0]).toBe('--model');
      expect(plan.args[1]).toBeTruthy();
      expect(plan.env.CURSOR_ENABLE_AUTHLESS).toBe('1');
      expect(plan.env.CURSOR_LOCAL_AGENT_BASE_URL).toBe('http://127.0.0.1:8080/v1');
      plan.cleanup();

      const kept = await planHostAgentLaunch('personal.codex', 'cursor', ['--model', 'already.set'], {
        gatewayUrl: 'http://127.0.0.1:8080',
      });
      expect(kept.args).toEqual(['--model', 'already.set']);
      kept.cleanup();
    } finally {
      if (prev == null) delete process.env.ASX_CURSOR_AGENT_LOCAL;
      else process.env.ASX_CURSOR_AGENT_LOCAL = prev;
      fs.rmSync(dummy, { force: true });
    }
  });

  it('moves the agy --model into the gateway base URL', async () => {
    const plan = await planHostAgentLaunch('ef.codex', 'agy', ['--print', 'hi', '--model', 'ef.codex GPT 5.5'], {
      gatewayUrl: 'http://127.0.0.1:8080',
    });
    try {
      expect(plan.args).toEqual(['--print', 'hi']);
      expect(plan.env.GOOGLE_GEMINI_BASE_URL).toBe('http://127.0.0.1:8080/asx-model/ef.codex%20GPT%205.5');
    } finally {
      plan.cleanup();
    }
  });

  it('errors clearly when agent-local is missing', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-no-agent-local-'));
    const prev = { HOME: process.env.HOME, PATH: process.env.PATH, ASX: process.env.ASX_CURSOR_AGENT_LOCAL, CMD: process.env.AGENT_LOCAL_COMMAND };
    process.env.HOME = home;
    process.env.PATH = '/usr/bin:/bin';
    delete process.env.ASX_CURSOR_AGENT_LOCAL;
    delete process.env.AGENT_LOCAL_COMMAND;
    try {
      await expect(planHostAgentLaunch('personal.codex', 'cursor', [], {
        gatewayUrl: 'http://127.0.0.1:8080',
        installCursorAgentLocal: false,
      })).rejects.toThrow(CURSOR_AGENT_LOCAL_HINT);
    } finally {
      process.env.HOME = prev.HOME;
      process.env.PATH = prev.PATH;
      if (prev.ASX == null) delete process.env.ASX_CURSOR_AGENT_LOCAL;
      else process.env.ASX_CURSOR_AGENT_LOCAL = prev.ASX;
      if (prev.CMD == null) delete process.env.AGENT_LOCAL_COMMAND;
      else process.env.AGENT_LOCAL_COMMAND = prev.CMD;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('installs agent-local via the official host script when missing', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-install-agent-local-'));
    const dummy = path.join(home, '.local', 'bin', 'agent-local');
    const prev = { HOME: process.env.HOME, PATH: process.env.PATH, ASX: process.env.ASX_CURSOR_AGENT_LOCAL, CMD: process.env.AGENT_LOCAL_COMMAND };
    process.env.HOME = home;
    process.env.PATH = '/usr/bin:/bin';
    delete process.env.ASX_CURSOR_AGENT_LOCAL;
    delete process.env.AGENT_LOCAL_COMMAND;
    try {
      expect(cursorAgentLocalInstallUrl('darwin')).toBe('https://cursor.com/internal-local-install?darwin=true&channel=prod');
      expect(cursorAgentLocalInstallUrl('linux')).toBe('https://cursor.com/internal-local-install?linux=true&channel=prod');
      expect(cursorAgentLocalInstallUrl('win32')).toBe('https://cursor.com/internal-local-install?win32=true&channel=prod');
      let ran = 0;
      const plan = await planHostAgentLaunch('personal.codex', 'cursor', [], {
        gatewayUrl: 'http://127.0.0.1:8080',
        installCursorAgentLocal: async () => {
          ran += 1;
          fs.mkdirSync(path.dirname(dummy), { recursive: true });
          fs.writeFileSync(dummy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        },
      });
      expect(ran).toBe(1);
      expect(plan.command).toBe(dummy);
      expect(plan.env.PATH?.split(path.delimiter)[0]).toBe(path.join(home, '.local', 'bin'));
      plan.cleanup();
    } finally {
      process.env.HOME = prev.HOME;
      process.env.PATH = prev.PATH;
      if (prev.ASX == null) delete process.env.ASX_CURSOR_AGENT_LOCAL;
      else process.env.ASX_CURSOR_AGENT_LOCAL = prev.ASX;
      if (prev.CMD == null) delete process.env.AGENT_LOCAL_COMMAND;
      else process.env.AGENT_LOCAL_COMMAND = prev.CMD;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('sets Claude slots and profile header for personal.codex virtual models', async () => {
    const { env, cleanup } = await setupAgentProxyEnv('claude', 'personal.codex', 'http://127.0.0.1:8080');
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8080');
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toContain('X-ASX-Profile: personal.codex');
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL || env.ANTHROPIC_MODEL).toBeTruthy();
    const slot = env.ANTHROPIC_DEFAULT_OPUS_MODEL || env.ANTHROPIC_MODEL || '';
    expect(slot === 'asx-proxy' || slot.startsWith('personal.codex') || slot.length > 0).toBe(true);
    cleanup();
  });

  it('ignores inherited GROK_HOME so asx always isolates the scratch home', async () => {
    const leaked = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-leaked-grok-'));
    const prev = process.env.GROK_HOME;
    process.env.GROK_HOME = leaked;
    try {
      const plan = await planHostAgentLaunch('personal.codex', 'grok', [], {
        gatewayUrl: 'http://127.0.0.1:8080',
      });
      expect(plan.env.GROK_HOME).toBeTruthy();
      expect(plan.env.GROK_HOME).not.toBe(leaked);
      expect(String(plan.env.GROK_HOME)).toMatch(/asx-gw-grok-/);
      plan.cleanup();
    } finally {
      if (prev == null) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = prev;
      fs.rmSync(leaked, { recursive: true, force: true });
    }
  });

  it('injects Grok config.toml and Pi models.json against the gateway, never docker', async () => {
    const grok = await planHostAgentLaunch('personal.codex', 'grok', [], {
      gatewayUrl: 'http://127.0.0.1:8080',
    });
    expect(grok.command).toBe('grok');
    expect(grok.command).not.toBe('docker');
    expect(grok.env.GROK_HOME).toBeTruthy();
    const grokCfg = fs.readFileSync(path.join(grok.env.GROK_HOME as string, 'config.toml'), 'utf8');
    expect(grokCfg).toContain('base_url = "http://127.0.0.1:8080/v1"');
    expect(grokCfg).toMatch(/allowed_models = \[/);
    grok.cleanup();

    const pi = await planHostAgentLaunch('personal.codex', 'pi', [], {
      gatewayUrl: 'http://127.0.0.1:8080',
    });
    expect(pi.command).toBe('pi');
    const modelsPath = path.join(pi.env.PI_CODING_AGENT_DIR as string, 'models.json');
    expect(fs.existsSync(modelsPath)).toBe(true);
    const models = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
    expect(models.providers['asx-proxy'].baseUrl).toBe('http://127.0.0.1:8080/v1');
    pi.cleanup();
  });

  it('plans asx [harness] spawn with gateway env (never docker exec)', async () => {
    const claude = await planHostAgentLaunch('personal.codex', 'claude', ['--help'], {
      gatewayUrl: 'http://127.0.0.1:8080',
    });
    expect(claude.command).toBe('claude');
    expect(claude.command).not.toBe('docker');
    expect(claude.args).toEqual(['--help']);
    expect(claude.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:8080/);
    claude.cleanup();

    const codex = await planHostAgentLaunch('personal.codex', 'codex', [], {
      gatewayUrl: 'http://127.0.0.1:8080',
    });
    expect(codex.command).toBe('codex');
    expect(codex.env.CODEX_HOME).toBeTruthy();
    const toml = fs.readFileSync(path.join(codex.env.CODEX_HOME as string, 'config.toml'), 'utf8');
    expect(toml).toContain('base_url = "http://127.0.0.1:8080/v1"');
    expect(toml).toMatch(/personal\.codex|asx-proxy|gpt-5/);
    codex.cleanup();

    const agy = await planHostAgentLaunch('personal.codex', 'agy', ['models'], {
      gatewayUrl: 'http://127.0.0.1:8080',
    });
    expect(agy.command).toBe(agy.env.ASX_AGY_WRAPPER);
    expect(agy.command).not.toBe('docker');
    expect(agy.env.HOME).toBeTruthy();
    expect(agy.env.HOME).not.toBe(process.env.HOME);
    expect(agy.args).toEqual(['models']);
    agy.cleanup();
  });

  it('injects harness bypass flags including Devin permission-mode', async () => {
    const claude = await planHostAgentLaunch('personal.codex', 'claude', ['-p', 'hi'], {
      gatewayUrl: 'http://127.0.0.1:8080',
      bypass: true,
    });
    expect(claude.args[0]).toBe('--dangerously-skip-permissions');
    claude.cleanup();

    const codex = await planHostAgentLaunch('personal.codex', 'codex', ['exec', 'hi'], {
      gatewayUrl: 'http://127.0.0.1:8080',
      bypass: true,
    });
    // The bypass flag must follow the subcommand — `codex --flag exec ...`
    // makes codex parse `exec` as a prompt, not a subcommand.
    expect(codex.args.slice(0, 2)).toEqual(['exec', '--dangerously-bypass-approvals-and-sandbox']);
    codex.cleanup();

    const devin = await planHostAgentLaunch('personal.codex', 'devin', ['-p', 'hi'], {
      gatewayUrl: 'http://127.0.0.1:8080',
      bypass: true,
    });
    expect(devin.args.slice(0, 2)).toEqual(['--permission-mode', 'dangerous']);
    expect(devin.env.DEVIN_PERMISSION_MODE).toBe('dangerous');
    expect(devin.env.CLAUDE_CODE_PERMISSION_MODE).toBeUndefined();
    devin.cleanup();
  });
});
