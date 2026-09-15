import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { injectProxyEndpoint, pickClaudeSlotModels } from './inject.js';

describe('injectProxyEndpoint', () => {
  it('sets Codex default model from backend choices', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-'));
    const env: NodeJS.ProcessEnv = {};
    try {
      await injectProxyEndpoint('codex', env, 'http://127.0.0.1:1234', tmp, 'zai');

      const config = fs.readFileSync(path.join(tmp, 'codex', 'config.toml'), 'utf8');
      expect(config).toContain('model = "glm-5.3"');
      expect(config).toContain('model_provider = "asx-proxy"');
      expect(config).toContain('model_catalog_json = ');
      expect(config).toContain('env_key = "ASX_PROXY_API_KEY"');
      expect(config).toContain('requires_openai_auth = false');
      const catalog = JSON.parse(fs.readFileSync(path.join(tmp, 'codex', 'models.json'), 'utf8'));
      expect(catalog.models[0]).toMatchObject({ slug: 'glm-5.3', display_name: 'glm-5.3', provider: 'asx-proxy', hidden: false });
      expect(env.ASX_PROXY_API_KEY).toBe('asx-proxy-dummy');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not place a missing tmpDir home under profiles/.agents', async () => {
    const env: NodeJS.ProcessEnv = {};
    await injectProxyEndpoint('codex', env, 'http://127.0.0.1:1234', undefined, 'zai');
    expect(env.CODEX_HOME).toBeTruthy();
    expect(env.CODEX_HOME).not.toMatch(/\.agents/);
    expect(env.CODEX_HOME).not.toMatch(/-adhoc/);
    const home = env.CODEX_HOME as string;
    expect(fs.existsSync(path.join(home, 'config.toml'))).toBe(true);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('remaps Claude built-in model slots to unique base models and enables gateway discovery', async () => {
    const env: NodeJS.ProcessEnv = {};
    await injectProxyEndpoint('claude', env, 'http://127.0.0.1:9999', undefined, 'codex');
    expect(env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY).toBe('1');
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('gpt-5.6-sol');
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('gpt-5.6-terra');
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('gpt-5.6-luna');
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('gpt-5.5');
    expect(env.ANTHROPIC_MODEL).toBe('gpt-5.6-sol');
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:9999');
  });

  it('exposes GPT-5.6 Sol/Terra/Luna in Pi models.json when backend is codex', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-pi-codex-'));
    const env: NodeJS.ProcessEnv = {};
    try {
      await injectProxyEndpoint('pi', env, 'http://127.0.0.1:4242', tmp, 'codex');
      const models = JSON.parse(fs.readFileSync(path.join(env.PI_CODING_AGENT_DIR!, 'models.json'), 'utf8'));
      const ids = models.providers['asx-proxy'].models.map((m: any) => m.id);
      expect(ids).toContain('gpt-5.6-sol');
      expect(ids).toContain('gpt-5.6-terra');
      expect(ids).toContain('gpt-5.6-luna');
      expect(ids.filter((id: string) => id.startsWith('gpt-5.6-sol')).length).toBe(1);
      expect(models.providers['asx-proxy'].baseUrl).toBe('http://127.0.0.1:4242/v1');
      const settings = JSON.parse(fs.readFileSync(path.join(env.PI_CODING_AGENT_DIR!, 'settings.json'), 'utf8'));
      expect(settings.defaultModel).toBe('gpt-5.6-sol');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exposes GPT-5.6 in Codex catalog when backend is codex', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-codex-56-'));
    const env: NodeJS.ProcessEnv = {};
    try {
      await injectProxyEndpoint('codex', env, 'http://127.0.0.1:4242', tmp, 'codex');
      const config = fs.readFileSync(path.join(tmp, 'codex', 'config.toml'), 'utf8');
      expect(config).toContain('model = "gpt-5.6-sol"');
      const catalog = JSON.parse(fs.readFileSync(path.join(tmp, 'codex', 'models.json'), 'utf8'));
      const slugs = catalog.models.map((m: any) => m.slug);
      expect(slugs).toContain('gpt-5.6-sol');
      expect(slugs).toContain('gpt-5.6-terra');
      expect(slugs).toContain('gpt-5.6-luna');
      expect(slugs.filter((s: string) => s.startsWith('gpt-5.6-sol')).length).toBe(1);
      const sol = catalog.models.find((m: any) => m.slug === 'gpt-5.6-sol');
      expect(sol.supported_reasoning_levels.map((e: any) => e.effort)).toEqual(
        expect.arrayContaining(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('writes Pi models.json + settings.json pointing at the ASX proxy (openai-completions)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-pi-'));
    const env: NodeJS.ProcessEnv = {};
    try {
      await injectProxyEndpoint('pi', env, 'http://127.0.0.1:4242', tmp, 'zai');

      expect(env.PI_CODING_AGENT_DIR).toBeTruthy();
      const agentDir = env.PI_CODING_AGENT_DIR!;
      // Must stay under the ASX-controlled tmp tree, not ~/.pi/agent
      expect(agentDir.startsWith(tmp)).toBe(true);

      const models = JSON.parse(fs.readFileSync(path.join(agentDir, 'models.json'), 'utf8'));
      const provider = models.providers['asx-proxy'];
      expect(provider).toBeTruthy();
      expect(provider.baseUrl).toBe('http://127.0.0.1:4242/v1');
      expect(provider.api).toBe('openai-completions');
      expect(provider.apiKey).toBe('asx-proxy-dummy');
      expect(Array.isArray(provider.models)).toBe(true);
      expect(provider.models.length).toBeGreaterThan(0);
      expect(provider.models[0].id).toBe('glm-5.3'); // zai backend default first choice

      const settings = JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'));
      expect(settings.defaultProvider).toBe('asx-proxy');
      expect(settings.defaultModel).toBe('glm-5.3');

      // auth.json present (stub) so pi home is complete
      expect(fs.existsSync(path.join(agentDir, 'auth.json'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('writes agy settings.json and environment pointing at ASX proxy', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-agy-'));
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    try {
      await injectProxyEndpoint('agy', env, 'http://127.0.0.1:4242', tmp, 'zai');
      expect(env.HOME).toBe(tmp);
      expect(env.GOOGLE_GEMINI_BASE_URL).toBe('http://127.0.0.1:4242');
      expect(env.GEMINI_API_KEY).toBe('asx-proxy-dummy');
      expect(env.PATH?.startsWith(path.join(tmp, 'bin'))).toBe(true);
      expect(env.ASX_AGY_WRAPPER).toBe(path.join(tmp, 'bin', 'agy'));

      const settingsPath = path.join(tmp, '.gemini', 'antigravity-cli', 'settings.json');
      expect(fs.existsSync(settingsPath)).toBe(true);
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      expect(settings.modelProvider).toBe('gemini');
      expect(settings.model).toBe('glm-5.3');
      expect(settings.customModels['glm-5.3'].modelName).toBe('gemini-api://127.0.0.1:4242/models/glm-5.3');
      expect(fs.existsSync(path.join(tmp, 'bin', 'agy'))).toBe(true);
      const { execFileSync } = await import('node:child_process');
      const listed = execFileSync(env.ASX_AGY_WRAPPER as string, ['models'], {
        encoding: 'utf8',
        env,
        timeout: 5_000,
      });
      expect(listed).toContain('glm-5.3');
      expect(listed).not.toMatch(/Please sign in/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('puts grok and glm into Claude slots and Codex/Grok catalogs when those ids are injected', async () => {
    const union = [
      'personal.codex--gpt-5.6-sol',
      'personal.codex--gpt-5.6-terra',
      'personal.grok--grok-4.5',
      'personal.zai--glm-5.2',
    ];
    expect(pickClaudeSlotModels(union)).toEqual([
      'personal.grok--grok-4.5',
      'personal.zai--glm-5.2',
      'personal.codex--gpt-5.6-sol',
      'personal.codex--gpt-5.6-terra',
    ]);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-union-'));
    const env: NodeJS.ProcessEnv = {};
    try {
      await injectProxyEndpoint('codex', env, 'http://127.0.0.1:4242', tmp, 'codex', undefined, union);
      const catalog = JSON.parse(fs.readFileSync(path.join(tmp, 'codex', 'models.json'), 'utf8'));
      const slugs = catalog.models.map((m: any) => m.slug);
      expect(slugs).toContain('personal.grok--grok-4.5');
      expect(slugs).toContain('personal.zai--glm-5.2');
      expect(slugs.filter((s: string) => s.includes('gpt-5.6-sol')).length).toBe(1);

      const grokEnv: NodeJS.ProcessEnv = {};
      await injectProxyEndpoint('grok', grokEnv, 'http://127.0.0.1:4242', tmp, 'grok', undefined, union);
      const grokCfg = fs.readFileSync(path.join(grokEnv.GROK_HOME as string, 'config.toml'), 'utf8');
      expect(grokCfg).toContain('personal.grok--grok-4.5');
      expect(grokCfg).toContain('personal.zai--glm-5.2');
      expect(grokCfg).not.toMatch(/grok-4\.5-high/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('points agent-local at the gateway with authless dummy credentials', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-cursor-'));
    const env: NodeJS.ProcessEnv = { ASX_ACTIVE_PROFILE: 'personal.codex' };
    try {
      await injectProxyEndpoint('cursor', env, 'http://127.0.0.1:8080', tmp, 'codex');
      expect(env.CURSOR_CONFIG_DIR).toBe(path.join(tmp, 'cursor'));
      expect(env.CURSOR_LOCAL_AGENT_BASE_URL).toBe('http://127.0.0.1:8080/v1');
      expect(env.CURSOR_LOCAL_AGENT_API_KEY).toBe('asx-proxy-dummy');
      expect(env.CURSOR_ENABLE_AUTHLESS).toBe('1');
      expect(env.CURSOR_LOCAL_AGENT_MAX_RETRIES).toBe('1');
      expect(env.AGENT_LOCAL_MODELS).toContain('gpt-5.6-sol');
      expect(env.CURSOR_LOCAL_AGENT_HEADERS).toBe('X-ASX-Profile: personal.codex');
      expect(fs.existsSync(path.join(tmp, 'cursor', 'cli-config.json'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('writes isolated Devin credentials.toml aimed at the gateway', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-devin-'));
    const env: NodeJS.ProcessEnv = {};
    try {
      await injectProxyEndpoint('devin', env, 'http://127.0.0.1:8080', tmp, 'codex');
      expect(env.XDG_DATA_HOME).toBe(path.join(tmp, 'xdg'));
      expect(env.WINDSURF_API_SERVER_URL).toBe('http://127.0.0.1:8080');
      const cred = fs.readFileSync(path.join(tmp, 'xdg', 'devin', 'credentials.toml'), 'utf8');
      expect(cred).toContain('windsurf_api_key = "asx-proxy-dummy"');
      expect(cred).toContain('api_server_url = "http://127.0.0.1:8080"');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
