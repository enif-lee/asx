import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, type SpawnOptions } from 'node:child_process';
import chalk from 'chalk';
import { ensureGatewayRunning } from './server.js';
import { dlog } from '../utils/log.js';

export interface LaunchGatewayOptions {
  bypass?: boolean;
  debug?: boolean;
  cwd?: string;
}

export function setupAgentProxyEnv(
  frontend: string,
  backendProfile: string,
  gatewayUrl = 'http://127.0.0.1:8080'
): { env: NodeJS.ProcessEnv; tempDir: string; cleanup: () => void } {
  const normFront = frontend.toLowerCase();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `asx-gw-${normFront}-`));
  const env: NodeJS.ProcessEnv = { ...process.env };

  // Set universal profile header
  env.ASX_ACTIVE_PROFILE = backendProfile;

  if (normFront.includes('claude')) {
    // Claude Code proxy configuration
    env.CLAUDE_CONFIG_DIR = tempDir;
    env.ANTHROPIC_BASE_URL = `${gatewayUrl}/v1`;
    env.ANTHROPIC_API_KEY = 'asx-proxy-dummy';
    env.ANTHROPIC_CUSTOM_HEADERS = `X-ASX-Profile: ${backendProfile}`;

    // Dummy credentials stub so Claude Code doesn't invoke its native login
    const credPath = path.join(tempDir, '.credentials.json');
    try {
      fs.writeFileSync(credPath, JSON.stringify({
        claudeAiOauth: { accessToken: 'asx-proxy-dummy' },
      }), { mode: 0o600 });
    } catch {}
  } else if (normFront === 'codex') {
    // OpenAI Codex proxy configuration
    env.CODEX_HOME = tempDir;
    env.OPENAI_BASE_URL = `${gatewayUrl}/v1`;

    // config.toml with base_url pointing to gateway
    const configPath = path.join(tempDir, 'config.toml');
    const tomlContent = `
model = "${backendProfile}--gpt-5.6-sol"
model_provider = "asx-gateway"

[model_providers.asx-gateway]
name = "asx-gateway"
base_url = "${gatewayUrl}/v1"
wire_format = "chat_completions"
requires_api_key = false
`;
    try {
      fs.writeFileSync(configPath, tomlContent.trim(), 'utf8');
      fs.writeFileSync(path.join(tempDir, 'auth.json'), JSON.stringify({
        tokens: { access_token: 'asx-proxy-dummy', account_id: 'asx' },
      }), { mode: 0o600 });
    } catch {}
  } else if (normFront === 'agy' || normFront === 'gemini') {
    // Antigravity (agy) proxy configuration
    env.GEMINI_API_ENDPOINT = `${gatewayUrl}/v1beta`;
    env.GEMINI_API_KEY = 'asx-proxy-dummy';
    env.X_ASX_PROFILE = backendProfile;
  } else {
    // Generic fallback for OpenAPI compatible agents
    env.OPENAI_BASE_URL = `${gatewayUrl}/v1`;
    env.OPENAI_API_KEY = 'asx-proxy-dummy';
    env.HTTP_PROXY = '';
    env.HTTPS_PROXY = '';
  }

  const cleanup = () => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (e: any) {
      dlog(`[launch:cleanup] error removing ${tempDir}: ${e?.message}`);
    }
  };

  return { env, tempDir, cleanup };
}

export function getAgentBinary(frontend: string): string {
  const norm = frontend.toLowerCase();
  if (norm.includes('claude')) return 'claude';
  if (norm === 'codex') return 'codex';
  if (norm === 'agy' || norm === 'gemini') return 'agy';
  if (norm === 'grok') return 'grok';
  if (norm === 'pi') return 'pi';
  return frontend;
}

export async function launchWithGateway(
  backend: string,
  frontend: string,
  args: string[],
  opts: LaunchGatewayOptions = {}
): Promise<number> {
  const gatewayUrl = await ensureGatewayRunning();
  dlog(`[gateway-launch] backend=${backend}, frontend=${frontend}, gateway=${gatewayUrl}`);

  const { env, cleanup } = setupAgentProxyEnv(frontend, backend, gatewayUrl);
  const binary = getAgentBinary(frontend);

  const spawnArgs = [...args];
  if (opts.bypass) {
    if (binary === 'claude') spawnArgs.unshift('--dangerously-skip-permissions');
    else if (binary === 'codex') spawnArgs.unshift('--dangerously-bypass-approvals-and-sandbox');
    else if (binary === 'agy') spawnArgs.unshift('--dangerously-skip-permissions');
  }

  return new Promise((resolve) => {
    const child = spawn(binary, spawnArgs, {
      env,
      stdio: 'inherit',
      cwd: opts.cwd || process.cwd(),
      shell: process.platform === 'win32',
    });

    const handleSig = (sig: NodeJS.Signals) => {
      cleanup();
      try { child.kill(sig); } catch {}
      process.exit(sig === 'SIGINT' ? 130 : 143);
    };

    process.once('SIGINT', handleSig);
    process.once('SIGTERM', handleSig);

    child.on('close', (code) => {
      process.off('SIGINT', handleSig);
      process.off('SIGTERM', handleSig);
      cleanup();
      resolve(code ?? 0);
    });

    child.on('error', (err) => {
      cleanup();
      console.error(chalk.red(`Failed to launch agent binary "${binary}": ${err.message}`));
      resolve(1);
    });
  });
}
