import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dlog } from '../utils/log.js';
import { backendChoices, refreshBackendChoices, type BackendChoice } from './models.js';
import { slugPresentedModelId, contextWindowForModelId } from './model-id.js';
import { codexModelInfo } from './adapters/codex.js';
import { gatewayClientKey } from '../gateway/gateway-config.js';
import { getAsxConfigDir } from '../utils/platform.js';

// The configured gateway key (gateway.json apiKeys[0]) replaces the dummy
// secret harnesses send, so enabling inbound auth keeps `asx run` working.
const DUMMY_KEY = 'asx-proxy-dummy';
function proxyKey(current?: string): string {
  return gatewayClientKey() || current || DUMMY_KEY;
}
import {
  HARNESS_OVERRIDE_FILES,
  isAsxScratchPath,
  overlayJsonObject,
  overlayToml,
  readJsonFile,
  readTextIfExists,
  resolveUserHarnessHome,
  shareHarnessHome,
  writeJsonFile,
} from './harness-home.js';

/**
 * Persistent scratch home for harnesses that store absolute paths to their own
 * home (Codex). Override files are removed so each launch re-copies the user's
 * current config before the injector overlays it.
 */
export function stableHarnessHome(harness: string, profile: string): string {
  const root = process.env.ASX_HARNESS_HOMES || path.join(getAsxConfigDir(), 'harness-homes');
  const dir = path.join(root, `${harness}-${profile.replace(/[^A-Za-z0-9._-]/g, '_')}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of HARNESS_OVERRIDE_FILES) {
    const p = path.join(dir, name);
    try { if (fs.lstatSync(p).isFile()) fs.rmSync(p); } catch {}
  }
  return dir;
}

/**
 * Earlier launches symlinked Codex *.sqlite files one by one; a database first
 * created inside the scratch home stayed a real file there while its later
 * -wal/-shm pointed into ~/.codex — "unable to open database file". Move any
 * such database into the user home when the user home has none, and remove
 * every sqlite entry from the scratch home.
 */
export function adoptCodexSqlite(scratchHome: string, userHome: string): void {
  let names: string[];
  try { names = fs.readdirSync(scratchHome); } catch { return; }
  for (const name of names.filter((n) => /\.sqlite$/.test(n))) {
    const p = path.join(scratchHome, name);
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { continue; }
    if (st.isFile()) {
      const target = path.join(userHome, name);
      // Never overwrite the user's own database (its -wal may hold data the
      // main file doesn't show yet); only adopt names the user home lacks.
      if (!fs.existsSync(target)) {
        try {
          fs.mkdirSync(userHome, { recursive: true });
          fs.renameSync(p, target);
          for (const suf of ['-wal', '-shm', '-journal']) {
            try { if (fs.lstatSync(p + suf).isFile()) fs.renameSync(p + suf, target + suf); } catch {}
          }
        } catch (e: any) { dlog(`[asx-proxy] adopt ${name}: ${e?.message || e}`); }
      } else {
        dlog(`[asx-proxy] ${name}: user home already has one — dropping the scratch copy`);
      }
    }
  }
  for (const name of names.filter((n) => /\.sqlite(-wal|-shm|-journal)?$/.test(n))) {
    try { fs.rmSync(path.join(scratchHome, name), { force: true }); } catch {}
  }
}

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

export interface InjectAuxModels {
  /** Model id used for grok's server-side web_search sub-requests. */
  webSearch?: string;
}

/**
 * Picker rows to inject. Plain ids still work; objects carry the provider's
 * real upstream id (`model`) plus effort / context-window metadata so
 * harness configs get per-model values instead of flat fallbacks.
 */
export type InjectModel = string | (Partial<BackendChoice> & { id: string });

/** Catalog value → known table on the upstream id → flat 200k. */
function injectContextWindow(c: BackendChoice): number {
  return c.contextWindow ?? contextWindowForModelId(c.model) ?? 200_000;
}

export async function injectProxyEndpoint(
  sourceProvider: string,
  env: NodeJS.ProcessEnv,
  proxyBaseUrl: string, // e.g. http://127.0.0.1:18742
  tmpDir?: string,
  backendProvider?: string,
  backendCredential?: string,
  modelIds?: InjectModel[],
  modelAliases?: Map<string, string>,
  auxModels?: InjectAuxModels,
): Promise<void> {
  const prov = sourceProvider.toLowerCase();
  const backend = (backendProvider || prov).toLowerCase();
  if (backendCredential) {
    await refreshBackendChoices(backend, { credential: backendCredential });
  }
  const choices: BackendChoice[] = (modelIds && modelIds.length > 0)
    ? modelIds.map((m) => typeof m === 'string'
        ? { id: m, model: modelAliases?.get(m) || m }
        : { ...m, model: m.model || modelAliases?.get(m.id) || m.id })
    : backendChoices(backend);

  if (prov === 'codex') {
    await injectCodexProxy(tmpDir, proxyBaseUrl, env, choices, modelAliases);
  } else if (prov.includes('claude')) {
    await injectClaudeProxy(env, proxyBaseUrl, choices.map((c) => c.id), tmpDir, new Map(choices.map((c) => [c.id, injectContextWindow(c)])));
  } else if (prov === 'grok') {
    await injectGrokProxy(tmpDir, proxyBaseUrl, env, choices, auxModels);
  } else if (prov === 'pi') {
    await injectPiProxy(tmpDir, proxyBaseUrl, env, choices);
  } else if (prov === 'agy' || prov === 'gemini') {
    await injectAgyProxy(tmpDir, proxyBaseUrl, env, choices.map((c) => c.id));
  } else if (prov === 'cursor' || prov === 'cursor-agent') {
    injectCursorProxy(tmpDir, proxyBaseUrl, env, choices.map((c) => c.id));
  } else if (prov === 'devin') {
    injectDevinProxy(tmpDir, proxyBaseUrl, env, choices.map((c) => c.id));
  }
}

async function injectCodexProxy(tmpDir: string | undefined, proxyBaseUrl: string, env: NodeJS.ProcessEnv, models: BackendChoice[], modelAliases?: Map<string, string>) {
  const userHome = resolveUserHarnessHome(env, 'CODEX_HOME', '.codex');
  let codexHome = env.CODEX_HOME as string | undefined;
  if (!codexHome && tmpDir) {
    // Codex records each thread's rollout by absolute path under CODEX_HOME in
    // the shared state_*.sqlite. A per-launch temp home makes every recorded
    // path dangle once the launch ends ("no rollout found" on resume), so
    // gateway launches reuse one stable home per backend profile.
    codexHome = env.ASX_ACTIVE_PROFILE ? stableHarnessHome('codex', env.ASX_ACTIVE_PROFILE) : path.join(tmpDir, 'codex');
  }
  if (!codexHome) {
    codexHome = scratchAgentHome('codex');
  }

  env.CODEX_HOME = codexHome;
  // Codex keeps thread metadata in state_*.sqlite (shared) but rollouts under
  // sessions/ — which ~/.codex may not have yet. Without it the rollouts land
  // in the scratch home and `resume` fails later with "no rollout found".
  // SQLite state (threads, goals, memories, logs) opens straight from the user
  // home via sqlite_home: per-file symlinks broke because SQLite keeps its
  // -wal/-shm beside the path it opened, not beside the symlink target.
  if (userHome) adoptCodexSqlite(codexHome, userHome);
  shareHarnessHome(userHome, codexHome, {
    ensureDirs: ['sessions', 'archived_sessions'],
    skipPattern: userHome ? /\.sqlite(-wal|-shm|-journal)?$/ : undefined,
  });

  const cfgPath = path.join(codexHome, 'config.toml');
  const catalogPath = path.join(codexHome, 'models.json');
  const providerId = 'asx-proxy';
  const model = models[0]?.id || 'asx-proxy';
  const modelWindow = models[0] ? injectContextWindow(models[0]) : 200_000;
  const base = proxyBaseUrl.replace(/\/+$/, '');
  env.ASX_PROXY_API_KEY = proxyKey(env.ASX_PROXY_API_KEY);

  const q = (s: string) => JSON.stringify(s);
  const merged = overlayToml(readTextIfExists(cfgPath), {
    preamble: {
      model: q(model),
      model_provider: q(providerId),
      model_catalog_json: q(catalogPath),
      model_context_window: String(modelWindow),
      model_auto_compact_token_limit: String(Math.floor(modelWindow * 0.8)),
      model_supports_reasoning_summaries: 'false',
      model_reasoning_summary: q('none'),
      ...(userHome ? { sqlite_home: q(userHome) } : {}),
      // Print/TUI analysis must be able to read the cwd without -b.
      approval_policy: q('on-failure'),
      approval_mode: q('on-failure'),
      sandbox_mode: q('workspace-write'),
    },
    replaceTables: {
      [`model_providers.${providerId}`]: {
        name: q('ASX Proxy'),
        base_url: q(`${base}/v1`),
        env_key: q('ASX_PROXY_API_KEY'),
        wire_api: q('responses'),
        requires_openai_auth: 'false',
      },
    },
  });

  try {
    const entries = models.map((c, i) => codexModelInfo(c.id, i, {
      provider: providerId,
      hidden: false,
      effort: c.effort,
      efforts: c.efforts,
      contextWindow: c.contextWindow ?? contextWindowForModelId(c.model),
    }));
    // Hidden aliases keyed by the real model slug so spawn_agent's
    // "Unknown model" validation accepts canonical ids (e.g. `gpt-5.6-terra`)
    // the model invents, without polluting the /model picker.
    const seen = new Set(models.map((c) => c.id));
    for (const c of models) {
      const real = modelAliases?.get(c.id);
      if (real && !seen.has(real)) {
        seen.add(real);
        entries.push(codexModelInfo(real, entries.length, { provider: providerId, hidden: true, visibility: 'hide' }));
      }
    }
    fs.writeFileSync(catalogPath, JSON.stringify({ models: entries }, null, 2), { mode: 0o600 });
    fs.writeFileSync(cfgPath, merged, { mode: 0o600 });
    env.OPENAI_API_KEY = proxyKey(env.OPENAI_API_KEY);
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

/** Smallest known window below Claude Code's 200k assumption, else undefined. */
export function claudeContextCap(ids: string[], windows?: Map<string, number>): number | undefined {
  const known = ids.map((id) => windows?.get(id)).filter((w): w is number => typeof w === 'number' && w > 0);
  if (!known.length) return undefined;
  const min = Math.min(...known);
  return min < 200_000 ? min : undefined;
}

/** Session default: skip Fable so older Claude Code CLIs can start. */
export function pickClaudeDefaultModel(ids: string[]): string | undefined {
  return ids.find((id) => !/fable/i.test(id)) || ids[0];
}

const FAST_RE = /haiku|flash|fast|mini|luna|lite|lightning|nano|small/i;
const STRONG_RE = /opus|\bsol\b|\bpro\b|max|ultra|terra|grok 4\.7(?! fast)|glm5\.3(?! flash)/i;

/**
 * Slots for `$profile $name` ids (launch order puts the chosen backend's own
 * models first): Claude Code sends background work (titles, hooks, Explore
 * subagents) to HAIKU and heavy subagents to OPUS, so fill them by role from
 * the backend account instead of by list position.
 * Order: OPUS, SONNET, HAIKU, FABLE.
 */
function pickRoleSlots(ids: string[]): string[] {
  const acct = ids[0].split(' ')[0];
  const own = ids.filter((id) => id.split(' ')[0] === acct);
  const pool = own.length ? own : ids;
  const nonFable = pool.filter((id) => !/fable/i.test(id));
  const base = nonFable.length ? nonFable : pool;
  const sonnet = base.find((id) => /sonnet/i.test(id)) || base.find((id) => !FAST_RE.test(id)) || base[0];
  const opus = base.find((id) => /opus/i.test(id)) || base.find((id) => STRONG_RE.test(id) && !FAST_RE.test(id)) || sonnet;
  const haiku = base.find((id) => /haiku/i.test(id)) || base.find((id) => FAST_RE.test(id)) || sonnet;
  const fable = pool.find((id) => /fable/i.test(id)) || opus;
  return [opus, sonnet, haiku, fable];
}

/** Prefer one model per account so grok/glm get a slot, then fill from the rest. */
export function pickClaudeSlotModels(ids: string[], n = CLAUDE_MODEL_SLOTS.length): string[] {
  if (ids.length && !ids.some((id) => id.includes('--')) && ids[0].includes(' ') && n === CLAUDE_MODEL_SLOTS.length) {
    return pickRoleSlots(ids);
  }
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

/** Copy ~/.claude.json into the scratch config dir without oauth secrets. */
function seedClaudeJson(tmpDir: string, env: NodeJS.ProcessEnv): void {
  const dest = path.join(tmpDir, '.claude.json');
  if (fs.existsSync(dest)) return;
  const home = (env.HOME && !isAsxScratchPath(env.HOME)) ? env.HOME : '';
  const src = home ? path.join(home, '.claude.json') : '';
  let base: Record<string, unknown> = {};
  if (src && fs.existsSync(src)) {
    const parsed = readJsonFile(src);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      base = { ...(parsed as Record<string, unknown>) };
    }
  }
  delete base.oauthAccount;
  delete base.claudeAiOauth;
  writeJsonFile(dest, overlayJsonObject(base, { hasCompletedOnboarding: true }));
}

async function injectClaudeProxy(env: NodeJS.ProcessEnv, proxyBaseUrl: string, models: string[], tmpDir?: string, windows?: Map<string, number>) {
  // Isolate Claude's config home so auth status does not read the user's real Keychain.
  // Sessions / hooks / plugins / skills are symlinked from ~/.claude for continuity.
  const userHome = resolveUserHarnessHome(env, 'CLAUDE_CONFIG_DIR', '.claude');
  if (tmpDir) {
    env.CLAUDE_CONFIG_DIR = tmpDir;
    shareHarnessHome(userHome, tmpDir);
    seedClaudeJson(tmpDir, env);
    try {
      fs.writeFileSync(path.join(tmpDir, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: proxyKey() },
      }), { mode: 0o600 });
    } catch {}
    const settingsPath = path.join(tmpDir, 'settings.json');
    writeJsonFile(settingsPath, overlayJsonObject(readJsonFile(settingsPath), {
      permissions: {
        defaultMode: 'acceptEdits',
        allow: ['Read', 'Glob', 'Grep', 'Bash'],
      },
    }));
  }
  // Headless -p has no TTY to approve reads; acceptEdits lets analysis work.
  if (!env.CLAUDE_CODE_PERMISSION_MODE) env.CLAUDE_CODE_PERMISSION_MODE = 'acceptEdits';
  // Claude Code respects ANTHROPIC_BASE_URL for all model calls.
  // We point it at our proxy. Auth is handled inside proxy using target cred.
  env.ANTHROPIC_BASE_URL = proxyBaseUrl.replace(/\/$/, '');
  env.ANTHROPIC_API_KEY = proxyKey(env.ANTHROPIC_API_KEY);
  env.ANTHROPIC_AUTH_TOKEN = gatewayClientKey() || env.ANTHROPIC_AUTH_TOKEN || 'asx-proxy-token';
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
  // Default the session to a non-Fable backend model. Claude Code <2.1.251
  // rejects Fable 5.1 before the first turn.
  const sessionModel = pickClaudeDefaultModel(models);
  if (sessionModel && !env.ANTHROPIC_MODEL) env.ANTHROPIC_MODEL = sessionModel;
  // Gateway ids aren't in Claude Code's model catalog, so it assumes a 200k
  // window and auto-compacts to that. A backend with a smaller window would
  // overflow first in a long session; cap to the smallest window among the
  // session and slot models (only ever lowers the default).
  const cap = claudeContextCap([env.ANTHROPIC_MODEL, ...slots].filter(Boolean) as string[], windows);
  if (cap && !env.CLAUDE_CODE_MAX_CONTEXT_TOKENS) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(cap);
  // Also help openai-shim paths if claude is in shim mode
  env.OPENAI_BASE_URL = proxyBaseUrl;
}

async function injectGrokProxy(tmpDir: string | undefined, proxyBaseUrl: string, env: NodeJS.ProcessEnv, models: BackendChoice[], auxModels?: InjectAuxModels) {
  const userHome = resolveUserHarnessHome(env, 'GROK_HOME', '.grok');
  let grokHome = env.GROK_HOME as string | undefined;
  if (!grokHome && tmpDir) {
    grokHome = path.join(tmpDir, 'grok');
  }
  if (!grokHome) {
    grokHome = scratchAgentHome('grok');
  }

  env.GROK_HOME = grokHome;
  env.GROK_PROMPT_SUGGESTIONS = '0';
  shareHarnessHome(userHome, grokHome);

  const base = proxyBaseUrl.replace(/\/+$/, '');

  // Copy user config.toml then pin virtual models. grok 1.0 always lists
  // first-party grok-4.6 / grok-4.5; those ignore [model.*] overlays and hit
  // cli-chat-proxy with session auth. allowed_models blocks that path.
  const list: BackendChoice[] = models.length ? models : [{ id: 'asx-proxy', model: 'asx-proxy' }];
  const ids = list.map((c) => c.id);
  const q = (s: string) => JSON.stringify(s);
  // Header inner name is model."id" — q(m) already includes the quotes.
  const modelTables: Record<string, Record<string, string>> = {};
  for (const c of list) {
    modelTables[`model.${q(c.id)}`] = {
      model: q(c.id),
      base_url: q(`${base}/v1`),
      name: q(c.id),
      api_backend: q('chat_completions'),
      api_key: q(proxyKey()),
      context_window: String(injectContextWindow(c)),
    };
  }

  const cfgPath = path.join(grokHome, 'config.toml');
  const configContent = overlayToml(readTextIfExists(cfgPath), {
    tables: {
      models: {
        default: q(ids[0]),
        allowed_models: `[${ids.map(q).join(', ')}]`,
        // Title/recap/search/fork otherwise keep first-party grok-4.x and
        // hit cli-chat-proxy without auth — that aborts the session after turn 1.
        session_summary: q(ids[0]),
        // web_search is a server-side tool: grok posts to {base}/v1/responses
        // and expects web_search_call items back. Non-grok backends cannot
        // execute it, so prefer a grok-backed virtual model when one exists.
        web_search: q(auxModels?.webSearch || ids[0]),
        image_description: q(ids[0]),
        prompt_suggestion: q(ids[0]),
      },
      ui: {
        permission_mode: q('always-approve'),
        fork_secondary_model: q(ids[0]),
        // Ghost-text completions after every turn hit the same thinking
        // model and come back content-empty → Grok "Empty response".
        prompt_suggestions: 'false',
      },
    },
    replaceTables: modelTables,
  });

  try {
    fs.writeFileSync(cfgPath, configContent, { mode: 0o600 });
    dlog(`[asx-proxy] Injected Grok config at ${cfgPath}`);
    dlog(`[asx-proxy] base_url=${base} models=[${ids.join(', ')}]`);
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
  models: BackendChoice[],
): Promise<void> {
  const userHome = resolveUserHarnessHome(env, 'PI_CODING_AGENT_DIR', path.join('.pi', 'agent'));
  let agentDir = env.PI_CODING_AGENT_DIR as string | undefined;
  if (!agentDir && tmpDir) agentDir = path.join(tmpDir, 'pi-agent');
  if (!agentDir) {
    agentDir = scratchAgentHome('pi');
  }
  env.PI_CODING_AGENT_DIR = agentDir;
  shareHarnessHome(userHome, agentDir);

  const base = proxyBaseUrl.replace(/\/+$/, '');
  // Pi openai-completions clients append paths like /chat/completions to baseUrl;
  // ASX proxy serves those under /v1/… so baseUrl must include /v1.
  const baseUrl = `${base}/v1`;
  const list: BackendChoice[] = models.length ? models : [{ id: 'asx-proxy', model: 'asx-proxy' }];
  const defaultModel = list[0].id;

  const modelsDoc = {
    providers: {
      'asx-proxy': {
        baseUrl,
        api: 'openai-completions',
        apiKey: proxyKey(),
        authHeader: true,
        compat: {
          supportsDeveloperRole: false,
          supportsReasoningEffort: false,
          supportsUsageInStreaming: false,
        },
        models: list.map((c) => ({
          id: c.id,
          name: c.id,
          reasoning: false,
          input: ['text'],
          contextWindow: injectContextWindow(c),
          maxTokens: 16384,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        })),
      },
    },
  };

  try {
    const modelsPath = path.join(agentDir, 'models.json');
    const settingsPath = path.join(agentDir, 'settings.json');
    const authPath = path.join(agentDir, 'auth.json');
    writeJsonFile(modelsPath, modelsDoc);
    writeJsonFile(settingsPath, overlayJsonObject(readJsonFile(settingsPath), {
      defaultProvider: 'asx-proxy',
      defaultModel,
      defaultProjectTrust: 'always',
    }));
    if (!fs.existsSync(authPath)) {
      fs.writeFileSync(authPath, '{}\n', { mode: 0o600 });
    }
    dlog(`[asx-proxy] Injected Pi models.json at ${modelsPath}`);
    dlog(`[asx-proxy] baseUrl=${baseUrl} defaultModel=${defaultModel} models=[${list.map((c) => c.id).join(', ')}]`);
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
  const userHome = (env.HOME && !isAsxScratchPath(env.HOME)) ? env.HOME : undefined;
  const userAgy = userHome ? path.join(userHome, '.gemini', 'antigravity-cli') : undefined;
  const userGemini = userHome ? path.join(userHome, '.gemini') : undefined;
  const agyHome = tmpDir || scratchAgentHome('agy');
  env.HOME = agyHome;
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  delete env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE;
  delete env.AGY_ADC_AUTH;

  const settingsDir = path.join(agyHome, '.gemini', 'antigravity-cli');
  const geminiDir = path.join(agyHome, '.gemini');
  const binDir = path.join(agyHome, 'bin');
  shareHarnessHome(userGemini, geminiDir, { skip: ['antigravity-cli'] });
  shareHarnessHome(userAgy, settingsDir);
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  try { fs.chmodSync(settingsDir, 0o700); } catch {}
  try { fs.chmodSync(agyHome, 0o700); } catch {}

  const base = proxyBaseUrl.replace(/\/+$/, '');
  const host = base.replace(/^https?:\/\//, '');
  env.GOOGLE_GEMINI_BASE_URL = base;
  env.GEMINI_API_KEY = proxyKey(env.GEMINI_API_KEY);
  env.GOOGLE_API_KEY = env.GEMINI_API_KEY;

  const list = models.length ? models : ['asx-proxy'];
  const defaultModel = list[0];
  // agy accepts custom models as gemini-api://<host>/models/<id> (see the binary's
  // adHocCustomModelResolver). Keys are the ids shown in `agy models` / `--model`.
  const customModels: Record<string, { modelName: string }> = {};
  for (const id of list) {
    customModels[id] = { modelName: `gemini-api://${host}/models/${id}` };
  }
  try {
    const settingsPath = path.join(settingsDir, 'settings.json');
    const prev = overlayJsonObject(readJsonFile(settingsPath), {
      modelProvider: 'gemini',
      model: defaultModel,
    });
    prev.customModels = { ...((prev.customModels as object) || {}), ...customModels };
    writeJsonFile(settingsPath, prev);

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
  const userHome = resolveUserHarnessHome(env, 'CURSOR_CONFIG_DIR', '.cursor');
  const home = tmpDir ? path.join(tmpDir, 'cursor') : scratchAgentHome('cursor');
  shareHarnessHome(userHome, home);
  env.CURSOR_CONFIG_DIR = home;

  const defaultModel = models[0] || 'asx-proxy';
  const cfgPath = path.join(home, 'cli-config.json');
  writeJsonFile(cfgPath, overlayJsonObject(readJsonFile(cfgPath), {
    model: { modelId: defaultModel, displayModelId: defaultModel, displayName: defaultModel, displayNameShort: defaultModel },
    selectedModel: { modelId: defaultModel },
    hasChangedDefaultModel: true,
  }));

  const base = proxyBaseUrl.replace(/\/+$/, '');
  const v1 = `${base}/v1`;
  env.CURSOR_LOCAL_AGENT_BASE_URL = v1;
  env.ANTHROPIC_BASE_URL = v1;
  env.CURSOR_LOCAL_AGENT_API_KEY = proxyKey(env.CURSOR_LOCAL_AGENT_API_KEY);
  env.ANTHROPIC_AUTH_TOKEN = proxyKey(env.ANTHROPIC_AUTH_TOKEN);
  env.CURSOR_ENABLE_AUTHLESS = '1';
  env.CURSOR_LOCAL_AGENT_MAX_RETRIES = env.CURSOR_LOCAL_AGENT_MAX_RETRIES || '1';
  if (models.length) env.AGENT_LOCAL_MODELS = models.join(',');
  const profile = env.ASX_ACTIVE_PROFILE || env.X_ASX_PROFILE;
  if (profile) env.CURSOR_LOCAL_AGENT_HEADERS = `X-ASX-Profile: ${profile}`;
  dlog(`[asx-proxy] Injected cursor agent-local env base=${v1} models=${models.length}`);
}

/** Devin CLI — isolate XDG home and point api_server_url at the gateway Connect-RPC surface. */
function injectDevinProxy(tmpDir: string | undefined, proxyBaseUrl: string, env: NodeJS.ProcessEnv, models: string[]) {
  const xdg = tmpDir ? path.join(tmpDir, 'xdg') : scratchAgentHome('devin-xdg');
  const dataDir = path.join(xdg, 'devin');
  const userXdg = (env.XDG_DATA_HOME && !isAsxScratchPath(env.XDG_DATA_HOME))
    ? env.XDG_DATA_HOME
    : ((env.HOME && !isAsxScratchPath(env.HOME)) ? path.join(env.HOME, '.local', 'share') : undefined);
  const userDevin = userXdg ? path.join(userXdg, 'devin') : undefined;
  shareHarnessHome(userDevin, dataDir, { override: [] });
  env.XDG_DATA_HOME = xdg;
  const userConfigHome = (env.XDG_CONFIG_HOME && !isAsxScratchPath(env.XDG_CONFIG_HOME))
    ? env.XDG_CONFIG_HOME
    : ((env.HOME && !isAsxScratchPath(env.HOME)) ? path.join(env.HOME, '.config') : undefined);
  const configHome = tmpDir ? path.join(tmpDir, 'xdg-config') : scratchAgentHome('devin-xdg-config');
  shareHarnessHome(userConfigHome ? path.join(userConfigHome, 'devin') : undefined, path.join(configHome, 'devin'));
  env.XDG_CONFIG_HOME = configHome;
  const cacheHome = tmpDir ? path.join(tmpDir, 'xdg-cache') : scratchAgentHome('devin-xdg-cache');
  env.XDG_CACHE_HOME = cacheHome;
  const defaultModel = slugPresentedModelId(models[0] || 'asx-proxy');
  env.DEVIN_MODEL = defaultModel;
  // Print mode rejects unconfirmed tools. `auto` only allows read-only, so
  // analysis (`find_file_by_name` / `exec`) dies. Match Grok always-approve.
  if (!env.DEVIN_PERMISSION_MODE) env.DEVIN_PERMISSION_MODE = 'dangerous';
  const cfgPath = path.join(configHome, 'devin', 'config.json');
  writeJsonFile(cfgPath, overlayJsonObject(readJsonFile(cfgPath), {
    agent: { model: defaultModel },
  }));
  const base = proxyBaseUrl.replace(/\/+$/, '');
  env.WINDSURF_API_SERVER_URL = base;
  // credentials.toml is auth — never symlink. Copy-overlay if the user file exists.
  const credPath = path.join(dataDir, 'credentials.toml');
  const merged = overlayToml(userDevin ? readTextIfExists(path.join(userDevin, 'credentials.toml')) : '', {
    preamble: {
      windsurf_api_key: JSON.stringify(proxyKey()),
      api_server_url: JSON.stringify(base),
    },
  });
  fs.writeFileSync(credPath, merged, { mode: 0o600 });
  dlog(`[asx-proxy] Injected devin credentials.toml api_server_url=${base} models=${models.length}`);
}

