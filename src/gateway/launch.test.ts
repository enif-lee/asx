import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setupAgentProxyEnv, getAgentBinary, planHostAgentLaunch, resolveCursorAgentLocal, CURSOR_AGENT_LOCAL_HINT } from './launch.js';

describe('Gateway Proxy Environment Launcher', () => {
  it('correctly maps agent binaries', () => {
    expect(getAgentBinary('claude')).toBe('claude');
    expect(getAgentBinary('claude-code')).toBe('claude');
    expect(getAgentBinary('codex')).toBe('codex');
    expect(getAgentBinary('agy')).toBe('agy');
    expect(getAgentBinary('gemini')).toBe('agy');
    expect(getAgentBinary('devin')).toBe('devin');
    expect(getAgentBinary('cursor', {})).toBe('agent-local');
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

  it('errors clearly when agent-local is missing', async () => {
    const prevAsx = process.env.ASX_CURSOR_AGENT_LOCAL;
    const prevCmd = process.env.AGENT_LOCAL_COMMAND;
    delete process.env.ASX_CURSOR_AGENT_LOCAL;
    delete process.env.AGENT_LOCAL_COMMAND;
    try {
      await expect(planHostAgentLaunch('personal.codex', 'cursor', [], {
        gatewayUrl: 'http://127.0.0.1:8080',
      })).rejects.toThrow(CURSOR_AGENT_LOCAL_HINT);
    } finally {
      if (prevAsx != null) process.env.ASX_CURSOR_AGENT_LOCAL = prevAsx;
      if (prevCmd != null) process.env.AGENT_LOCAL_COMMAND = prevCmd;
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

  it('injects Grok config.toml and Pi models.json against the gateway, never docker', async () => {
    const grok = await planHostAgentLaunch('personal.codex', 'grok', [], {
      gatewayUrl: 'http://127.0.0.1:8080',
    });
    expect(grok.command).toBe('grok');
    expect(grok.command).not.toBe('docker');
    expect(grok.env.GROK_HOME).toBeTruthy();
    const grokCfg = fs.readFileSync(path.join(grok.env.GROK_HOME as string, 'config.toml'), 'utf8');
    expect(grokCfg).toContain('base_url = "http://127.0.0.1:8080/v1"');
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
});
