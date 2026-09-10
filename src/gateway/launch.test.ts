import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { setupAgentProxyEnv, getAgentBinary, planHostAgentLaunch } from './launch.js';

describe('Gateway Proxy Environment Launcher', () => {
  it('correctly maps agent binaries', () => {
    expect(getAgentBinary('claude')).toBe('claude');
    expect(getAgentBinary('claude-code')).toBe('claude');
    expect(getAgentBinary('codex')).toBe('codex');
    expect(getAgentBinary('agy')).toBe('agy');
    expect(getAgentBinary('gemini')).toBe('agy');
  });

  it('sets up Claude Code proxy environment with ANTHROPIC_BASE_URL and custom headers', () => {
    const { env, tempDir, cleanup } = setupAgentProxyEnv('claude', 'work.codex', 'http://127.0.0.1:8080');

    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8080/v1');
    expect(env.ANTHROPIC_API_KEY).toBe('asx-proxy-dummy');
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toContain('X-ASX-Profile: work.codex');
    expect(env.CLAUDE_CONFIG_DIR).toBe(tempDir);

    // Verify stub exists
    expect(fs.existsSync(path.join(tempDir, '.credentials.json'))).toBe(true);

    cleanup();
    expect(fs.existsSync(tempDir)).toBe(false);
  });

  it('sets up Codex proxy environment with config.toml pointing to gateway', () => {
    const { env, tempDir, cleanup } = setupAgentProxyEnv('codex', 'personal.claude', 'http://127.0.0.1:8080');

    expect(env.OPENAI_BASE_URL).toBe('http://127.0.0.1:8080/v1');
    expect(env.CODEX_HOME).toBe(tempDir);

    const configToml = fs.readFileSync(path.join(tempDir, 'config.toml'), 'utf8');
    expect(configToml).toContain('base_url = "http://127.0.0.1:8080/v1"');
    expect(configToml).toContain('personal.claude--gpt-5.6-sol');

    cleanup();
    expect(fs.existsSync(tempDir)).toBe(false);
  });

  it('sets up agy proxy environment pointing at the gateway', () => {
    const { env, cleanup } = setupAgentProxyEnv('agy', 'work.agy', 'http://127.0.0.1:8080');
    expect(env.GEMINI_API_ENDPOINT).toBe('http://127.0.0.1:8080/v1beta');
    expect(env.GEMINI_API_KEY).toBe('asx-proxy-dummy');
    expect(env.X_ASX_PROFILE).toBe('work.agy');
    cleanup();
  });

  it('plans asx [harness] launch without a profile argument (gateway env, never docker)', () => {
    const claude = planHostAgentLaunch('', 'claude', ['--help'], {
      gatewayUrl: 'http://127.0.0.1:8080',
    });
    expect(claude.command).toBe('claude');
    expect(claude.command).not.toBe('docker');
    expect(claude.args).toEqual(['--help']);
    expect(claude.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8080/v1');
    claude.cleanup();

    const codex = planHostAgentLaunch('personal.codex', 'codex', [], {
      gatewayUrl: 'http://127.0.0.1:8080',
    });
    expect(codex.command).toBe('codex');
    expect(codex.command).not.toBe('docker');
    expect(codex.env.OPENAI_BASE_URL).toBe('http://127.0.0.1:8080/v1');
    const toml = fs.readFileSync(path.join(codex.env.CODEX_HOME as string, 'config.toml'), 'utf8');
    expect(toml).toContain('personal.codex--gpt-5.6-sol');
    expect(toml).toContain('base_url = "http://127.0.0.1:8080/v1"');
    codex.cleanup();
  });

  it('plans a host agent spawn (not docker exec) with gateway base URLs', () => {
    const claude = planHostAgentLaunch('work.codex', 'claude', ['-p', 'hi'], {
      gatewayUrl: 'http://127.0.0.1:8080',
    });
    expect(claude.command).toBe('claude');
    expect(claude.command).not.toBe('docker');
    expect(claude.args).not.toContain('exec');
    expect(claude.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8080/v1');
    claude.cleanup();

    const codex = planHostAgentLaunch('personal.claude', 'codex', [], {
      gatewayUrl: 'http://127.0.0.1:9090',
    });
    expect(codex.command).toBe('codex');
    expect(codex.command).not.toBe('docker');
    expect(codex.env.OPENAI_BASE_URL).toBe('http://127.0.0.1:9090/v1');
    codex.cleanup();

    const agy = planHostAgentLaunch('work.zai', 'agy', [], {
      gatewayUrl: 'http://127.0.0.1:8080',
    });
    expect(agy.command).toBe('agy');
    expect(agy.args[0]).not.toBe('exec');
    expect(agy.env.GEMINI_API_ENDPOINT).toBe('http://127.0.0.1:8080/v1beta');
    agy.cleanup();
  });
});
