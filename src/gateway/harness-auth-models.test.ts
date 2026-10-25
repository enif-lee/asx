import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { setupAgentProxyEnv } from './launch.js';

const execFileAsync = promisify(execFile);

function resolveBin(bin: string): string | null {
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

async function spawnCapture(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 20_000,
): Promise<{ code: number; out: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      env,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { code: 0, out: `${stdout}\n${stderr}` };
  } catch (err: any) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      out: `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`,
    };
  }
}

function catalogFromInject(frontend: string, env: NodeJS.ProcessEnv, tempDir: string): string[] {
  if (frontend === 'claude') {
    return ['OPUS', 'SONNET', 'HAIKU', 'FABLE']
      .map((s) => env[`ANTHROPIC_DEFAULT_${s}_MODEL`])
      .filter((v): v is string => !!v);
  }
  if (frontend === 'codex') {
    const home = env.CODEX_HOME || path.join(tempDir, 'codex');
    const catalog = JSON.parse(fs.readFileSync(path.join(home, 'models.json'), 'utf8'));
    return (catalog.models || []).map((m: { slug?: string }) => m.slug).filter(Boolean);
  }
  if (frontend === 'grok') {
    const cfg = fs.readFileSync(path.join(env.GROK_HOME as string, 'config.toml'), 'utf8');
    return [...cfg.matchAll(/\[model\."([^"]+)"\]/g)].map((m) => m[1]);
  }
  if (frontend === 'pi') {
    const models = JSON.parse(fs.readFileSync(path.join(env.PI_CODING_AGENT_DIR as string, 'models.json'), 'utf8'));
    return (models.providers['asx-proxy']?.models || []).map((m: { id: string }) => m.id);
  }
  if (frontend === 'agy') {
    const settingsPath = path.join(env.HOME as string, '.gemini', 'antigravity-cli', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const fromMap = settings.customModels && typeof settings.customModels === 'object'
      ? Object.keys(settings.customModels)
      : [];
    if (fromMap.length) return fromMap;
    return settings.model ? [settings.model] : [];
  }
  if (frontend === 'cursor') {
    return (env.AGENT_LOCAL_MODELS || '').split(',').filter(Boolean);
  }
  if (frontend === 'devin') {
    const cred = path.join(env.XDG_DATA_HOME as string, 'devin', 'credentials.toml');
    return fs.existsSync(cred) && fs.readFileSync(cred, 'utf8').includes('asx-proxy-dummy')
      ? ['asx-proxy-dummy']
      : [];
  }
  return [];
}

describe('harness dummy auth + model catalog (shipped inject)', () => {
  const harnesses = ['claude', 'codex', 'grok', 'pi', 'agy', 'cursor', 'devin'] as const;

  for (const harness of harnesses) {
    it(`injects dummy auth and a non-empty catalog for ${harness}`, async () => {
      const { env, tempDir, cleanup } = await setupAgentProxyEnv(harness, 'personal.codex', 'http://127.0.0.1:8080');
      try {
        const catalog = catalogFromInject(harness, env, tempDir);
        expect(catalog.length).toBeGreaterThan(0);

        if (harness === 'claude') {
          expect(env.ANTHROPIC_API_KEY).toBeTruthy();
          expect(env.CLAUDE_CONFIG_DIR).toBeTruthy();
          expect(fs.existsSync(path.join(env.CLAUDE_CONFIG_DIR as string, '.credentials.json'))).toBe(true);
        }
        if (harness === 'codex') {
          expect(env.OPENAI_API_KEY || env.ASX_PROXY_API_KEY).toBeTruthy();
          expect(fs.existsSync(path.join(env.CODEX_HOME as string, 'auth.json'))).toBe(true);
        }

        const bin = resolveBin(harness === 'claude' ? 'claude' : harness);
        if (!bin && harness !== 'agy') return;

        if (harness === 'claude') {
          const { code, out } = await spawnCapture(bin!, ['auth', 'status', '--json'], env);
          expect(code).toBe(0);
          const json = JSON.parse(out.match(/\{[\s\S]*\}/)?.[0] || '{}');
          expect(json.loggedIn).toBe(true);
          expect(String(json.authMethod || json.apiKeySource || '')).toMatch(/api_key|ANTHROPIC_API_KEY|oauth/i);
        } else if (harness === 'codex') {
          const auth = await spawnCapture(bin!, ['login', 'status'], env);
          expect(auth.code).toBe(0);
          expect(auth.out).toMatch(/logged in|API key configured/i);
          expect(auth.out).not.toMatch(/^Not logged in$/m);
          const models = await spawnCapture(bin!, ['debug', 'models'], env, 30_000);
          expect(models.code).toBe(0);
          expect(catalog.length).toBeGreaterThan(0);
          expect(models.out).toContain(catalog[0]);
          const printed = catalog.filter((id) => models.out.includes(id));
          expect(printed.length).toBeGreaterThan(0);
        } else if (harness === 'grok') {
          const { code, out } = await spawnCapture(bin!, ['models'], env);
          expect(code).toBe(0);
          expect(catalog.some((id) => out.includes(id))).toBe(true);
          expect(out).not.toMatch(/^\s*[-*]\s+grok-4\.\d+\s*$/m);
        } else if (harness === 'pi') {
          const { code, out } = await spawnCapture(bin!, ['--list-models'], env);
          expect(code).toBe(0);
          expect(catalog.some((id) => out.includes(id))).toBe(true);
        } else if (harness === 'agy') {
          expect(env.HOME).toBe(tempDir);
          expect(env.GEMINI_API_KEY).toBeTruthy();
          expect(env.ASX_AGY_WRAPPER).toBeTruthy();
          const wrapper = env.ASX_AGY_WRAPPER as string;
          expect(fs.existsSync(wrapper)).toBe(true);
          const { code, out } = await spawnCapture(wrapper, ['models'], env);
          expect(code).toBe(0);
          expect(out).not.toMatch(/Please sign in/i);
          expect(catalog.some((id) => out.includes(id))).toBe(true);
        }
      } finally {
        cleanup();
      }
    }, 30_000);
  }
});
