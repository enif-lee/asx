import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Canonical OAuth auth-CLI ids that must be ensurable inside the vault container. */
export const OAUTH_HARNESS_IDS = ['claude', 'codex', 'grok', 'agy', 'pi'] as const;
export type OAuthHarnessId = (typeof OAUTH_HARNESS_IDS)[number];

export type HarnessKind = 'oauth' | 'api-token' | 'unsupported';

export interface HarnessRecipe {
  /** Canonical backend id. */
  id: string;
  bin: string;
  kind: HarnessKind;
  /** npm global package used to install the auth CLI. Absent = PATH check only. */
  npmPackage?: string;
}

/**
 * Backend → install recipe. OAuth harnesses are installed in the vault container.
 * API-token backends (zai) and unsupported (cursor) are never installed as harnesses.
 */
export const HARNESS_RECIPES: Record<string, HarnessRecipe> = {
  claude: { id: 'claude', bin: 'claude', kind: 'oauth', npmPackage: '@anthropic-ai/claude-code' },
  'claude-code': { id: 'claude', bin: 'claude', kind: 'oauth', npmPackage: '@anthropic-ai/claude-code' },
  codex: { id: 'codex', bin: 'codex', kind: 'oauth', npmPackage: '@openai/codex' },
  grok: { id: 'grok', bin: 'grok', kind: 'oauth' },
  agy: { id: 'agy', bin: 'agy', kind: 'oauth' },
  gemini: { id: 'agy', bin: 'agy', kind: 'oauth' },
  pi: { id: 'pi', bin: 'pi', kind: 'oauth' },
  zai: { id: 'zai', bin: 'zai', kind: 'api-token' },
  cursor: { id: 'cursor', bin: 'cursor', kind: 'unsupported' },
};

export function resolveHarnessRecipe(backend: string): HarnessRecipe | undefined {
  const key = backend.trim().toLowerCase();
  return HARNESS_RECIPES[key];
}

/** True only for OAuth auth CLIs that the container engine should ensure. */
export function shouldEnsureHarness(backend: string): boolean {
  const recipe = resolveHarnessRecipe(backend);
  return !!recipe && recipe.kind === 'oauth';
}

export function oauthHarnessIds(): string[] {
  return [...OAUTH_HARNESS_IDS];
}

export interface HarnessIO {
  which(bin: string): Promise<string | null>;
  npmInstall(pkg: string): Promise<void>;
}

export interface HarnessEnsureResult {
  id: string;
  bin: string;
  skipped: boolean;
  reason?: string;
  path?: string;
  installed?: boolean;
}

const SAFE_BIN = /^[a-zA-Z0-9._-]+$/;

async function defaultWhich(bin: string): Promise<string | null> {
  if (!SAFE_BIN.test(bin)) return null;
  try {
    const { stdout } = await execFileAsync('sh', ['-c', `command -v ${bin}`], { timeout: 5000 });
    const p = stdout.trim();
    return p.length > 0 ? p : null;
  } catch {
    return null;
  }
}

async function defaultNpmInstall(pkg: string): Promise<void> {
  await execFileAsync('npm', ['install', '-g', pkg], { timeout: 180_000 });
}

export function defaultHarnessIO(): HarnessIO {
  return { which: defaultWhich, npmInstall: defaultNpmInstall };
}

/**
 * Ensure a single backend's auth CLI. API-token and unknown backends are skipped
 * without invoking which/npm.
 */
export async function ensureHarness(backend: string, io: HarnessIO = defaultHarnessIO()): Promise<HarnessEnsureResult> {
  const recipe = resolveHarnessRecipe(backend);
  if (!recipe || recipe.kind !== 'oauth') {
    return {
      id: recipe?.id || backend.toLowerCase(),
      bin: recipe?.bin || backend,
      skipped: true,
      reason: recipe?.kind === 'api-token' ? 'api-token-backend' : 'not-oauth-harness',
    };
  }

  const existing = await io.which(recipe.bin);
  if (existing) {
    return { id: recipe.id, bin: recipe.bin, skipped: false, path: existing, installed: false };
  }

  if (recipe.npmPackage) {
    await io.npmInstall(recipe.npmPackage);
    const installed = await io.which(recipe.bin);
    return {
      id: recipe.id,
      bin: recipe.bin,
      skipped: false,
      path: installed || undefined,
      installed: true,
    };
  }

  return { id: recipe.id, bin: recipe.bin, skipped: false, reason: 'binary-missing-no-recipe' };
}

/** Ensure every OAuth harness. Never includes zai or other token-only backends. */
export async function ensureOAuthHarnesses(io: HarnessIO = defaultHarnessIO()): Promise<HarnessEnsureResult[]> {
  const out: HarnessEnsureResult[] = [];
  for (const id of OAUTH_HARNESS_IDS) {
    out.push(await ensureHarness(id, io));
  }
  return out;
}
