import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { injectProxyEndpoint, pickClaudeDefaultModel, pickClaudeSlotModels } from './inject.js';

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
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('asx-slot:opus:gpt-5.6-sol');
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('asx-slot:sonnet:gpt-5.6-terra');
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('asx-slot:haiku:gpt-5.6-luna');
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('asx-slot:fable:gpt-5.5');
    // The picker still shows the launch-time pick.
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME).toBe('gpt-5.6-luna');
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
    expect(pickClaudeDefaultModel([
      'ed.claude Claude Fable 5.1',
      'ed.claude Claude Opus 4.6',
    ])).toBe('ed.claude Claude Opus 4.6');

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
      expect(grokCfg).toContain(`allowed_models = [${union.map((id) => JSON.stringify(id)).join(', ')}]`);
      expect(grokCfg).not.toMatch(/allowed_models = \[[^\]]*"grok-4\./);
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

  it('shares claude and codex sessions via symlink and keeps override files regular', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-share2-'));
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.claude', 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"tui":"fullscreen"}\n');
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { accessToken: 'secret' } }) + '\n');
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"real":true}\n');
    fs.mkdirSync(path.join(home, '.codex', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'notify = true\n');
    fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"tokens":{}}\n');
    const tmp = path.join(root, 'tmp');
    const env: NodeJS.ProcessEnv = { HOME: home };
    try {
      await injectProxyEndpoint('claude', env, 'http://127.0.0.1:9', tmp, 'codex', undefined, ['a']);
      expect(fs.lstatSync(path.join(env.CLAUDE_CONFIG_DIR as string, 'hooks')).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(path.join(env.CLAUDE_CONFIG_DIR as string, 'settings.json')).isSymbolicLink()).toBe(false);
      const claudeSettings = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR as string, 'settings.json'), 'utf8'));
      expect(claudeSettings.tui).toBe('fullscreen');
      expect(claudeSettings.permissions.defaultMode).toBe('acceptEdits');
      expect(claudeSettings.permissions.allow).toContain('Read');
      expect(env.CLAUDE_CODE_PERMISSION_MODE).toBe('acceptEdits');
      expect(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR as string, '.credentials.json'), 'utf8')).toContain('asx-proxy-dummy');
      expect(fs.existsSync(path.join(env.CLAUDE_CONFIG_DIR as string, '.claude.json'))).toBe(true);
      const claudeJson = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR as string, '.claude.json'), 'utf8'));
      expect(claudeJson.hasCompletedOnboarding).toBe(true);
      expect(claudeJson.oauthAccount).toBeUndefined();

      const cenv: NodeJS.ProcessEnv = { HOME: home };
      await injectProxyEndpoint('codex', cenv, 'http://127.0.0.1:9', tmp, 'codex', undefined, ['gpt']);
      expect(fs.lstatSync(path.join(cenv.CODEX_HOME as string, 'sessions')).isSymbolicLink()).toBe(true);
      const cfg = fs.readFileSync(path.join(cenv.CODEX_HOME as string, 'config.toml'), 'utf8');
      expect(cfg).toContain('notify = true');
      expect(cfg).toContain('model_provider = "asx-proxy"');
      expect(cfg).toContain('approval_policy = "on-failure"');
      expect(cfg).toContain('approval_mode = "on-failure"');
      expect(cfg).toContain('sandbox_mode = "workspace-write"');
      expect(fs.lstatSync(path.join(cenv.CODEX_HOME as string, 'config.toml')).isSymbolicLink()).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(cenv.CODEX_HOME as string, 'auth.json'), 'utf8')).auth_mode).toBe('apikey');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('shares grok sessions/hooks via symlink and overlays copied config.toml', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-share-'));
    const home = path.join(root, 'home');
    const userGrok = path.join(home, '.grok');
    fs.mkdirSync(path.join(userGrok, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(userGrok, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(userGrok, 'sessions', 'old.json'), '{"ok":true}\n');
    fs.writeFileSync(path.join(userGrok, 'config.toml'), `[hints]
worktree_tip_dismissed = true

[models]
default = "grok-4.6"
`);
    fs.writeFileSync(path.join(userGrok, 'auth.json'), '{"secret":"no"}\n');
    const tmp = path.join(root, 'tmp');
    const env: NodeJS.ProcessEnv = { HOME: home };
    try {
      await injectProxyEndpoint('grok', env, 'http://127.0.0.1:4242', tmp, 'grok', undefined, ['p.grok Grok 4.5']);
      const grokHome = env.GROK_HOME as string;
      expect(fs.lstatSync(path.join(grokHome, 'sessions')).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(path.join(grokHome, 'hooks')).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(grokHome, 'sessions', 'old.json'), 'utf8')).toContain('ok');
      expect(fs.existsSync(path.join(grokHome, 'auth.json'))).toBe(false);
      expect(fs.lstatSync(path.join(grokHome, 'config.toml')).isSymbolicLink()).toBe(false);
      const cfg = fs.readFileSync(path.join(grokHome, 'config.toml'), 'utf8');
      expect(cfg).toContain('worktree_tip_dismissed = true');
      expect(cfg).toContain('allowed_models = ["p.grok Grok 4.5"]');
      expect(cfg).toContain('default = "p.grok Grok 4.5"');
      expect(cfg).toContain('session_summary = "p.grok Grok 4.5"');
      expect(cfg).toContain('fork_secondary_model = "p.grok Grok 4.5"');
      expect(cfg).toContain('prompt_suggestions = false');
      expect(env.GROK_PROMPT_SUGGESTIONS).toBe('0');
      expect(cfg).not.toMatch(/^default = "grok-4\.6"$/m);
      expect(cfg).toContain('base_url = "http://127.0.0.1:4242/v1"');

      fs.rmSync(tmp, { recursive: true, force: true });
      expect(fs.existsSync(path.join(userGrok, 'sessions', 'old.json'))).toBe(true);
      expect(fs.readFileSync(path.join(userGrok, 'config.toml'), 'utf8')).toContain('default = "grok-4.6"');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('pins grok web_search to the aux model so server-side search reaches a search-capable backend', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-grok-aux-'));
    const env: NodeJS.ProcessEnv = { HOME: tmp };
    try {
      await injectProxyEndpoint('grok', env, 'http://127.0.0.1:4242', tmp, 'cursor', undefined,
        ['p.cursor Grok 4.6', 'p.grok Grok 4.6'], undefined, { webSearch: 'p.grok Grok 4.6' });
      const cfg = fs.readFileSync(path.join(env.GROK_HOME as string, 'config.toml'), 'utf8');
      expect(cfg).toContain('web_search = "p.grok Grok 4.6"');
      // Other aux slots stay on the profile model.
      expect(cfg).toContain('session_summary = "p.cursor Grok 4.6"');
      // Without an aux pin, web_search falls back to the first model.
      const env2: NodeJS.ProcessEnv = { HOME: tmp };
      await injectProxyEndpoint('grok', env2, 'http://127.0.0.1:4242', path.join(tmp, 't2'), 'cursor', undefined,
        ['p.cursor Grok 4.6']);
      const cfg2 = fs.readFileSync(path.join(env2.GROK_HOME as string, 'config.toml'), 'utf8');
      expect(cfg2).toContain('web_search = "p.cursor Grok 4.6"');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('carries per-model effort and context-window metadata into codex/grok/pi configs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-meta-'));
    const models = [
      { id: 'p.devin SWE 2', model: 'swe-2', efforts: ['low', 'medium', 'high'] },
      { id: 'ef.codex GPT 5.6 Sol', model: 'gpt-5.6-sol', contextWindow: 272000 },
      { id: 'p.grok Grok 4.5', model: 'grok-4.5' },
    ];
    try {
      const cenv: NodeJS.ProcessEnv = {};
      await injectProxyEndpoint('codex', cenv, 'http://127.0.0.1:4242', path.join(tmp, 'cod'), 'devin', undefined, models);
      const catalog = JSON.parse(fs.readFileSync(path.join(cenv.CODEX_HOME!, 'models.json'), 'utf8'));
      const swe = catalog.models.find((m: any) => m.slug === 'p.devin SWE 2');
      expect(swe.context_window).toBe(200000);
      expect(swe.supported_reasoning_levels.map((l: any) => l.effort)).toEqual(['low', 'medium', 'high']);
      const sol = catalog.models.find((m: any) => m.slug === 'ef.codex GPT 5.6 Sol');
      expect(sol.context_window).toBe(272000);
      const grokRow = catalog.models.find((m: any) => m.slug === 'p.grok Grok 4.5');
      expect(grokRow.context_window).toBe(256000);
      const cfg = fs.readFileSync(path.join(cenv.CODEX_HOME!, 'config.toml'), 'utf8');
      expect(cfg).toContain('model_context_window = 200000');
      expect(cfg).toContain('model_auto_compact_token_limit = 160000');

      const genv: NodeJS.ProcessEnv = {};
      await injectProxyEndpoint('grok', genv, 'http://127.0.0.1:4242', path.join(tmp, 'grk'), 'grok', undefined, models);
      const gcfg = fs.readFileSync(path.join(genv.GROK_HOME!, 'config.toml'), 'utf8');
      expect(gcfg).toContain('[model."p.grok Grok 4.5"]');
      expect(gcfg).toMatch(/model\."p\.grok Grok 4\.5"\][^[]*context_window = 256000/);
      expect(gcfg).toMatch(/model\."p\.devin SWE 2"\][^[]*context_window = 200000/);

      const penv: NodeJS.ProcessEnv = {};
      await injectProxyEndpoint('pi', penv, 'http://127.0.0.1:4242', path.join(tmp, 'pi'), 'grok', undefined, models);
      const piModels = JSON.parse(fs.readFileSync(path.join(penv.PI_CODING_AGENT_DIR!, 'models.json'), 'utf8'));
      const rows = piModels.providers['asx-proxy'].models;
      expect(rows.find((m: any) => m.id === 'ef.codex GPT 5.6 Sol').contextWindow).toBe(272000);
      expect(rows.find((m: any) => m.id === 'p.grok Grok 4.5').contextWindow).toBe(256000);
      expect(rows.find((m: any) => m.id === 'p.devin SWE 2').contextWindow).toBe(200000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('derives the codex config context window from the first injected model', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-inject-win-'));
    try {
      const env: NodeJS.ProcessEnv = {};
      await injectProxyEndpoint('codex', env, 'http://127.0.0.1:4242', tmp, 'codex', undefined,
        [{ id: 'ef.codex GPT 5.6 Sol', model: 'gpt-5.6-sol', contextWindow: 272000 }]);
      const cfg = fs.readFileSync(path.join(env.CODEX_HOME!, 'config.toml'), 'utf8');
      expect(cfg).toContain('model_context_window = 272000');
      expect(cfg).toContain('model_auto_compact_token_limit = 217600');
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
      expect(env.XDG_CONFIG_HOME).toBe(path.join(tmp, 'xdg-config'));
      expect(env.XDG_CACHE_HOME).toBe(path.join(tmp, 'xdg-cache'));
      expect(env.DEVIN_MODEL).toBeTruthy();
      expect(env.DEVIN_PERMISSION_MODE).toBe('dangerous');
      const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'xdg-config', 'devin', 'config.json'), 'utf8'));
      expect(cfg.agent.model).toBe(env.DEVIN_MODEL);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
