import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { setupAgentProxyEnv, getAgentBinary } from './launch.js';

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
});
