import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dlog } from '../utils/log.js';
import { backendChoices, refreshBackendChoices } from './models.js';
import { codexModelInfo } from './adapters/codex.js';

/** Process-temp scratch when the caller omitted tmpDir. Not a persistent profile home. */
function scratchAgentHome(provider: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `asx-${provider}-`));
  try { fs.chmodSync(dir, 0o700); } catch {}
  return dir;
}

// Inject proxy endpoint into the isolated temp environment so the *native binary*
// (codex or claude) talks to our local ASX proxy instead of real provider.
// backendProvider = the profile provider; its selectable models are shown to the agent.
// When backendCredential is set, we refresh the model list from the provider API first
// (Grok /v1/models, Z.AI /models) so the agent picker is not stuck on hardcoded defaults.

export async function injectProxyEndpoint(
  sourceProvider: string,
  env: NodeJS.ProcessEnv,
  proxyBaseUrl: string, // e.g. http://127.0.0.1:18742
  tmpDir?: string,
  backendProvider?: string,
  backendCredential?: string,
  modelIds?: string[],
): Promise<void> {
  const prov = sourceProvider.toLowerCase();
  const backend = (backendProvider || prov).toLowerCase();
  if (backendCredential) {
    await refreshBackendChoices(backend, { credential: backendCredential });
  }
  const choices = (modelIds && modelIds.length > 0)
    ? modelIds.map((id) => ({ id, model: id }))
    : backendChoices(backend);

  if (prov === 'codex') {
    await injectCodexProxy(tmpDir, proxyBaseUrl, env, choices.map((c) => c.id));
  } else if (prov.includes('claude')) {
    await injectClaudeProxy(env, proxyBaseUrl, choices.map((c) => c.id), tmpDir);
  } else if (prov === 'grok') {
    await injectGrokProxy(tmpDir, proxyBaseUrl, env, choices.map((c) => c.id));
  } else if (prov === 'pi') {
    await injectPiProxy(tmpDir, proxyBaseUrl, env, choices.map((c) => c.id));
  } else if (prov === 'agy' || prov === 'gemini') {
    await injectAgyProxy(tmpDir, proxyBaseUrl, env, choices.map((c) => c.id));
  } else if (prov === 'cursor' || prov === 'cursor-agent') {
    injectCursorProxy(tmpDir, proxyBaseUrl, env, choices.map((c) => c.id));
  } else if (prov === 'devin') {
    injectDevinProxy(tmpDir, proxyBaseUrl, env);
  }
}

async function injectCodexProxy(tmpDir: string | undefined, proxyBaseUrl: string, env: NodeJS.ProcessEnv, models: string[]) {
  // Determine the private CODEX_HOME we control
  let codexHome = env.CODEX_HOME as string | undefined;
  if (!codexHome && tmpDir) {
    codexHome = path.join(tmpDir, 'codex');
  }
  if (!codexHome) {
    codexHome = scratchAgentHome('codex');
    env.CODEX_HOME = codexHome;
  }

  env.CODEX_HOME = codexHome;
  const cfgPath = path.join(codexHome, 'config.toml');
  const catalogPath = path.join(codexHome, 'models.json');
  fs.mkdirSync(codexHome, { recursive: true });

  const providerId = 'asx-proxy';
  const model = models[0] || 'asx-proxy';
  // Important: Codex expects base_url to point to the root where /v1 or /responses lives.
  // We follow opencodex convention: base_url ends with /v1, wire_api=responses.
  const base = proxyBaseUrl.replace(/\/+$/, '');
  env.ASX_PROXY_API_KEY = env.ASX_PROXY_API_KEY || 'asx-proxy-dummy';

  // A clean, aggressive config that forces the proxy provider.
  // We overwrite the file with a minimal reliable content for this isolated run.
  const cleanConfig = `# ASX Proxy injected config for cross-provider execution
# This file is inside a private CODEX_HOME for this run only.
model = ${JSON.stringify(model)}
model_provider = "${providerId}"
model_catalog_json = ${JSON.stringify(catalogPath)}
model_context_window = 200000
model_auto_compact_token_limit = 160000
model_supports_reasoning_summaries = false
model_reasoning_summary = "none"

[model_providers.${providerId}]
name = "ASX Proxy"
base_url = "${base}/v1"
env_key = "ASX_PROXY_API_KEY"
wire_api = "responses"
requires_openai_auth = false
`;

  try {
    fs.writeFileSync(catalogPath, JSON.stringify({
      models: models.map((m, i) => codexModelInfo(m, i, { provider: providerId, hidden: false })),
    }, null, 2), { mode: 0o600 });
    fs.writeFileSync(cfgPath, cleanConfig, { mode: 0o600 });
    env.OPENAI_API_KEY = env.OPENAI_API_KEY || 'asx-proxy-dummy';
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
      auth_mode: 'apikey',
      OPENAI_API_KEY: env.OPENAI_API_KEY,
    }), { mode: 0o600 });

    dlog(`[asx-proxy] Injected Codex config at ${cfgPath}`);
    dlog(`[asx-proxy] base_url=${base}/v1  (model_provider=${providerId})`);
  } catch (e: any) {
    dlog('[asx proxy] failed to inject codex config.toml:', e?.message || e);
  }
}

// Claude Code's built-in Opus/Sonnet/Haiku/Fable model slots (there are exactly these four).
const CLAUDE_MODEL_SLOTS = ['OPUS', 'SONNET', 'HAIKU', 'FABLE'];

function slotRank(id: string): number {
  const rest = id.includes('--') ? id.split('--').slice(1).join('--') : id;
  if (rest === 'asx-proxy' || rest === 'default') return 9;
  if (/^grok/i.test(rest) || /\.grok--/.test(id)) return 0;
  if (/^glm/i.test(rest) || /\.zai--/.test(id)) return 1;
  if (/^gpt-/i.test(rest) || /\.codex--/.test(id)) return 2;
  if (/^claude/i.test(rest)) return 3;
  if (/^gemini/i.test(rest)) return 4;
  return 8;
}

/** Prefer one model per account so grok/glm get a slot, then fill from the rest. */
export function pickClaudeSlotModels(ids: string[], n = CLAUDE_MODEL_SLOTS.length): string[] {
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const acct = id.includes('--') ? id.split('--')[0] : '_';
    const list = groups.get(acct) || [];
    list.push(id);
    groups.set(acct, list);
  }
  const accountOrder = [...groups.keys()].sort((a, b) => slotRank(groups.get(a)![0]) - slotRank(groups.get(b)![0]));
  const slots: string[] = [];
  for (const acct of accountOrder) {
    if (slots.length >= n) break;
    const first = (groups.get(acct) || []).find((id) => slotRank(id) < 9);
    if (first) slots.push(first);
  }
  for (const id of ids) {
    if (slots.length >= n) break;
    if (!slots.includes(id) && slotRank(id) < 9) slots.push(id);
  }
  if (slots.length < n) {
    for (const id of ids) {
      if (slots.length >= n) break;
      if (!slots.includes(id)) slots.push(id);
    }
  }
  return slots;
}

async function injectClaudeProxy(env: NodeJS.ProcessEnv, proxyBaseUrl: string, models: string[], tmpDir?: string) {
  // Isolate Claude's config home so auth status does not read the user's real ~/.claude / Keychain.
  if (tmpDir) {
    env.CLAUDE_CONFIG_DIR = tmpDir;
    fs.mkdirSync(tmpDir, { recursive: true });
    try { fs.chmodSync(tmpDir, 0o700); } catch {}
    try {
      fs.writeFileSync(path.join(tmpDir, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: 'asx-proxy-dummy' },
      }), { mode: 0o600 });
    } catch {}
  }
  // Claude Code respects ANTHROPIC_BASE_URL for all model calls.
  // We point it at our proxy. Auth is handled inside proxy using target cred.
  env.ANTHROPIC_BASE_URL = proxyBaseUrl.replace(/\/$/, '');
  env.ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY || 'asx-proxy-dummy';
  env.ANTHROPIC_AUTH_TOKEN = env.ANTHROPIC_AUTH_TOKEN || 'asx-proxy-token';
  // Four built-in slots cannot hide Claude names; remap them onto a diverse slice of the
  // union (one per account when possible so grok/glm appear, not four Codex effort rows).
  // Extra union models show up via gateway discovery; ids are claude-asx- wrapped in formatModels.
  env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '1';
  const slots = pickClaudeSlotModels(models);
  slots.forEach((m, i) => {
    const slot = CLAUDE_MODEL_SLOTS[i];
    env[`ANTHROPIC_DEFAULT_${slot}_MODEL`] = m;
    env[`ANTHROPIC_DEFAULT_${slot}_MODEL_NAME`] = m;
    env[`ANTHROPIC_DEFAULT_${slot}_MODEL_DESCRIPTION`] = 'via asx proxy';
  });
  if (models.length > slots.length) {
    dlog(`[asx-proxy] ${models.length - slots.length} extra backend model(s) via gateway /v1/models`);
  }
  // Default the session to the first backend model instead of Claude's built-in Opus.
  if (models[0] && !env.ANTHROPIC_MODEL) env.ANTHROPIC_MODEL = models[0];
  // Also help openai-shim paths if claude is in shim mode
  env.OPENAI_BASE_URL = proxyBaseUrl;
}

async function injectGrokProxy(tmpDir: string | undefined, proxyBaseUrl: string, env: NodeJS.ProcessEnv, models: string[]) {
  let grokHome = env.GROK_HOME as string | undefined;
  if (!grokHome && tmpDir) {
    grokHome = path.join(tmpDir, 'grok');
  }
  if (!grokHome) {
    grokHome = scratchAgentHome('grok');
    env.GROK_HOME = grokHome;
  }

  env.GROK_HOME = grokHome;
  fs.mkdirSync(grokHome, { recursive: true });

  const base = proxyBaseUrl.replace(/\/+$/, '');

  // Custom-model config (verified grok 0.2.x schema). grok appends /chat/completions to base_url,
  // so base_url must include /v1. api_key here is a dummy; real backend auth lives in the proxy.
  // permission_mode=always-approve + api_key means headless `grok -p` needs no login/auth.json.
  // One entry per selectable backend model — grok's picker (Ctrl+M, /model, `-m`) lists them all;
  // the chosen id is sent back and the proxy maps it to the real upstream. Keys are quoted since
  // model ids contain dots, which are TOML table-path separators otherwise.
  const list = models.length ? models : ['asx-proxy'];
  const entries = list.map((m) => `[model."${m}"]
model = "${m}"
base_url = "${base}/v1"
name = "${m}"
api_backend = "chat_completions"
api_key = "asx-proxy-dummy"
context_window = 200000
`).join('\n');
  const configContent = `# ASX Proxy injected config for cross-provider execution
[models]
default = "${list[0]}"

[ui]
permission_mode = "always-approve"

${entries}`;

  const cfgPath = path.join(grokHome, 'config.toml');
  try {
    fs.writeFileSync(cfgPath, configContent, { mode: 0o600 });
    dlog(`[asx-proxy] Injected Grok config at ${cfgPath}`);
    dlog(`[asx-proxy] base_url=${base} models=[${list.join(', ')}]`);
  } catch (e: any) {
    dlog('[asx proxy] failed to inject grok config.toml:', e?.message || e);
  }
}

// Pi coding agent (https://pi.dev) — config under PI_CODING_AGENT_DIR (default ~/.pi/agent).
// Cross-provider: write models.json with a single custom provider that speaks OpenAI Chat
// Completions to the ASX proxy, plus settings.json defaultProvider/defaultModel so print
// mode picks it without --provider flags.
async function injectPiProxy(
  tmpDir: string | undefined,
  proxyBaseUrl: string,
  env: NodeJS.ProcessEnv,
  models: string[],
): Promise<void> {
  let agentDir = env.PI_CODING_AGENT_DIR as string | undefined;
  if (!agentDir && tmpDir) agentDir = path.join(tmpDir, 'pi-agent');
  if (!agentDir) {
    agentDir = scratchAgentHome('pi');
  }
  env.PI_CODING_AGENT_DIR = agentDir;
  fs.mkdirSync(agentDir, { recursive: true });
  try { fs.chmodSync(agentDir, 0o700); } catch {}

  const base = proxyBaseUrl.replace(/\/+$/, '');
  // Pi openai-completions clients append paths like /chat/completions to baseUrl;
  // ASX proxy serves those under /v1/… so baseUrl must include /v1.
  const baseUrl = `${base}/v1`;
  const list = models.length ? models : ['asx-proxy'];
  const defaultModel = list[0];

  const modelsDoc = {
    providers: {
      'asx-proxy': {
        baseUrl,
        api: 'openai-completions',
        apiKey: 'asx-proxy-dummy',
        authHeader: true,
        compat: {
          supportsDeveloperRole: false,
          supportsReasoningEffort: false,
          supportsUsageInStreaming: false,
        },
        models: list.map((id) => ({
          id,
          name: id,
          reasoning: false,
          input: ['text'],
          contextWindow: 200000,
          maxTokens: 16384,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        })),
      },
    },
  };

  const settingsDoc = {
    defaultProvider: 'asx-proxy',
    defaultModel,
    // Avoid interactive trust prompts in isolated cross-provider homes.
    defaultProjectTrust: 'always',
  };

  try {
    const modelsPath = path.join(agentDir, 'models.json');
    const settingsPath = path.join(agentDir, 'settings.json');
    // Empty auth.json: models.json apiKey satisfies custom-provider auth for pi.
    const authPath = path.join(agentDir, 'auth.json');
    fs.writeFileSync(modelsPath, JSON.stringify(modelsDoc, null, 2), { mode: 0o600 });
    fs.writeFileSync(settingsPath, JSON.stringify(settingsDoc, null, 2), { mode: 0o600 });
    if (!fs.existsSync(authPath)) {
      fs.writeFileSync(authPath, '{}', { mode: 0o600 });
    }
    dlog(`[asx-proxy] Injected Pi models.json at ${modelsPath}`);
    dlog(`[asx-proxy] baseUrl=${baseUrl} defaultModel=${defaultModel} models=[${list.join(', ')}]`);
  } catch (e: any) {
    dlog('[asx proxy] failed to inject pi models.json:', e?.message || e);
  }
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function resolveOnPath(cmd: string, pathEnv: string | undefined, skipDir?: string): string | undefined {
  if (!pathEnv) return undefined;
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir || (skipDir && path.resolve(dir) === path.resolve(skipDir))) continue;
    const candidate = path.join(dir, cmd);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return undefined;
}

async function injectAgyProxy(tmpDir: string | undefined, proxyBaseUrl: string, env: NodeJS.ProcessEnv, models: string[]) {
  // Isolate from the user's ~/.gemini and macOS Keychain (go-keyring shells out to `security`).
  const agyHome = tmpDir || scratchAgentHome('agy');
  env.HOME = agyHome;
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  delete env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE;
  delete env.AGY_ADC_AUTH;

  const settingsDir = path.join(agyHome, '.gemini', 'antigravity-cli');
  const binDir = path.join(agyHome, 'bin');
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  try { fs.chmodSync(settingsDir, 0o700); } catch {}
  try { fs.chmodSync(agyHome, 0o700); } catch {}

  const base = proxyBaseUrl.replace(/\/+$/, '');
  const host = base.replace(/^https?:\/\//, '');
  env.GOOGLE_GEMINI_BASE_URL = base;
  env.GEMINI_API_KEY = env.GEMINI_API_KEY || 'asx-proxy-dummy';
  env.GOOGLE_API_KEY = env.GEMINI_API_KEY;

  const list = models.length ? models : ['asx-proxy'];
  const defaultModel = list[0];
  // agy accepts custom models as gemini-api://<host>/models/<id> (see the binary's
  // adHocCustomModelResolver). Keys are the ids shown in `agy models` / `--model`.
  const customModels: Record<string, { modelName: string }> = {};
  for (const id of list) {
    customModels[id] = { modelName: `gemini-api://${host}/models/${id}` };
  }
  const settingsDoc = {
    modelProvider: 'gemini',
    model: defaultModel,
    customModels,
  };

  try {
    const settingsPath = path.join(settingsDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify(settingsDoc, null, 2), { mode: 0o600 });

    const catalogPath = path.join(settingsDir, 'asx-models.txt');
    fs.writeFileSync(catalogPath, list.map((id) => `${id}\t${id}`).join('\n') + '\n', { mode: 0o600 });

    // agy models with GEMINI_API_KEY prints a hardcoded Gemini 3.x catalog and never
    // GETs GOOGLE_GEMINI_BASE_URL. Shadow `agy models` with a wrapper that prints the
    // injected catalog; every other invocation execs the real binary.
    const realAgy = resolveOnPath('agy', env.PATH, binDir);
    const wrapperPath = path.join(binDir, 'agy');
    const wrapper = realAgy
      ? `#!/bin/sh
if [ "$1" = "models" ] && [ "$2" != "-h" ] && [ "$2" != "--help" ]; then
  cat ${shQuote(catalogPath)}
  exit 0
fi
exec ${shQuote(realAgy)} "$@"
`
      : `#!/bin/sh
if [ "$1" = "models" ]; then
  cat ${shQuote(catalogPath)}
  exit 0
fi
echo "agy: real binary not found on PATH" >&2
exit 127
`;
    fs.writeFileSync(wrapperPath, wrapper, { mode: 0o755 });
    env.ASX_AGY_WRAPPER = wrapperPath;
    env.PATH = `${binDir}${path.delimiter}${env.PATH || ''}`;

    if (process.platform === 'darwin') {
      const realSecurity = '/usr/bin/security';
      const stub = `#!/bin/sh
# Isolated agy home: never return the user's Keychain gemini/antigravity item.
if echo " $* " | grep -q " find-generic-password "; then
  echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2
  exit 44
fi
${fs.existsSync(realSecurity) ? `exec ${shQuote(realSecurity)} "$@"` : 'exit 44'}
`;
      fs.writeFileSync(path.join(binDir, 'security'), stub, { mode: 0o755 });
    }

    dlog(`[asx-proxy] Injected agy settings.json at ${settingsPath}`);
    dlog(`[asx-proxy] GOOGLE_GEMINI_BASE_URL=${base} model=${defaultModel} models=[${list.join(', ')}]`);
  } catch (e: any) {
    dlog('[asx proxy] failed to inject agy settings.json:', e?.message || e);
  }
}

/** Cursor Agent Local (`agent-local`) — OpenAI or Anthropic wire against the gateway. */
function injectCursorProxy(
  tmpDir: string | undefined,
  proxyBaseUrl: string,
  env: NodeJS.ProcessEnv,
  models: string[],
) {
  const home = tmpDir ? path.join(tmpDir, 'cursor') : scratchAgentHome('cursor');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(home, 0o700); } catch {}
  env.CURSOR_CONFIG_DIR = home;
  try { fs.writeFileSync(path.join(home, 'cli-config.json'), '{}\n'); } catch {}

  const base = proxyBaseUrl.replace(/\/+$/, '');
  const v1 = `${base}/v1`;
  env.CURSOR_LOCAL_AGENT_BASE_URL = v1;
  env.ANTHROPIC_BASE_URL = v1;
  env.CURSOR_LOCAL_AGENT_API_KEY = env.CURSOR_LOCAL_AGENT_API_KEY || 'asx-proxy-dummy';
  env.ANTHROPIC_AUTH_TOKEN = env.ANTHROPIC_AUTH_TOKEN || 'asx-proxy-dummy';
  env.CURSOR_ENABLE_AUTHLESS = '1';
  env.CURSOR_LOCAL_AGENT_MAX_RETRIES = env.CURSOR_LOCAL_AGENT_MAX_RETRIES || '1';
  if (models.length) env.AGENT_LOCAL_MODELS = models.join(',');
  const profile = env.ASX_ACTIVE_PROFILE || env.X_ASX_PROFILE;
  if (profile) env.CURSOR_LOCAL_AGENT_HEADERS = `X-ASX-Profile: ${profile}`;
  dlog(`[asx-proxy] Injected cursor agent-local env base=${v1} models=${models.length}`);
}

/** Devin CLI — isolate XDG home and point api_server_url at the gateway Connect-RPC surface. */
function injectDevinProxy(tmpDir: string | undefined, proxyBaseUrl: string, env: NodeJS.ProcessEnv) {
  const xdg = tmpDir ? path.join(tmpDir, 'xdg') : scratchAgentHome('devin-xdg');
  const dataDir = path.join(xdg, 'devin');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  env.XDG_DATA_HOME = xdg;
  const base = proxyBaseUrl.replace(/\/+$/, '');
  env.WINDSURF_API_SERVER_URL = base;
  const toml = [
    'windsurf_api_key = "asx-proxy-dummy"',
    `api_server_url = ${JSON.stringify(base)}`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dataDir, 'credentials.toml'), toml, { mode: 0o600 });
  dlog(`[asx-proxy] Injected devin credentials.toml api_server_url=${base}`);
}

