import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Canonical OAuth auth-CLI ids that must be ensurable inside the vault container. */
export const OAUTH_HARNESS_IDS = ['claude', 'codex', 'grok', 'agy', 'pi', 'cursor', 'devin'] as const;
export type OAuthHarnessId = (typeof OAUTH_HARNESS_IDS)[number];

export type HarnessKind = 'oauth' | 'api-token' | 'unsupported';

export interface HarnessRecipe {
  /** Canonical backend id. */
  id: string;
  bin: string;
  kind: HarnessKind;
  /** npm global package used to install the auth CLI. Absent = PATH check only. */
  npmPackage?: string;
  /** Non-npm installer (CLIs that ship via curl install scripts). */
  installer?: 'cursor-cli' | 'devin-cli' | 'grok-cli' | 'agy-cli';
  /** Shell snippet (`sh -c`) fallback when the IO has no dedicated installer (e.g. per-user vault installs). */
  installScript?: string;
}

/**
 * Backend → install recipe. OAuth harnesses are installed in the vault container.
 * API-token backends (zai) are never installed as harnesses.
 */
export const HARNESS_RECIPES: Record<string, HarnessRecipe> = {
  claude: { id: 'claude', bin: 'claude', kind: 'oauth', npmPackage: '@anthropic-ai/claude-code' },
  'claude-code': { id: 'claude', bin: 'claude', kind: 'oauth', npmPackage: '@anthropic-ai/claude-code' },
  codex: { id: 'codex', bin: 'codex', kind: 'oauth', npmPackage: '@openai/codex' },
  grok: { id: 'grok', bin: 'grok', kind: 'oauth', installer: 'grok-cli', installScript: 'curl -fsSL https://x.ai/cli/install.sh | bash' },
  xai: { id: 'grok', bin: 'grok', kind: 'oauth', installer: 'grok-cli', installScript: 'curl -fsSL https://x.ai/cli/install.sh | bash' },
  agy: { id: 'agy', bin: 'agy', kind: 'oauth', installer: 'agy-cli', installScript: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' },
  gemini: { id: 'agy', bin: 'agy', kind: 'oauth', installer: 'agy-cli', installScript: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' },
  pi: { id: 'pi', bin: 'pi', kind: 'oauth', npmPackage: '@earendil-works/pi-coding-agent' },
  zai: { id: 'zai', bin: 'zai', kind: 'api-token' },
  glm: { id: 'zai', bin: 'zai', kind: 'api-token' },
  cursor: { id: 'cursor', bin: 'cursor-agent', kind: 'oauth', installer: 'cursor-cli', installScript: 'curl https://cursor.com/install -fsS | bash' },
  devin: { id: 'devin', bin: 'devin', kind: 'oauth', installer: 'devin-cli', installScript: 'curl -fsSL https://cli.devin.ai/install.sh | bash' },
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
  installCursorCli?(): Promise<void>;
  installDevinCli?(): Promise<void>;
  installGrokCli?(): Promise<void>;
  installAgyCli?(): Promise<void>;
  runScript?(script: string): Promise<void>;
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

/** Official installer: ~/.local/bin/{agent,cursor-agent}. Copy into /usr/local so vault users can exec it. */
export async function installCursorCli(): Promise<void> {
  await execFileAsync('bash', ['-lc', 'curl -fsSL https://cursor.com/install | bash'], {
    timeout: 180_000,
    env: process.env,
  });
  const fs = await import('node:fs');
  const path = await import('node:path');
  const home = process.env.HOME || '/root';
  const srcShare = path.join(home, '.local', 'share', 'cursor-agent');
  const destShare = '/usr/local/share/cursor-agent';
  let bin = path.join(home, '.local', 'bin', 'cursor-agent');
  try {
    if (fs.existsSync(srcShare) && fs.existsSync('/usr/local/share')) {
      fs.cpSync(srcShare, destShare, { recursive: true, force: true });
      const versions = path.join(destShare, 'versions');
      if (fs.existsSync(versions)) {
        for (const v of fs.readdirSync(versions)) {
          const candidate = path.join(versions, v, 'cursor-agent');
          if (fs.existsSync(candidate)) { bin = candidate; break; }
        }
      }
    }
    if (!fs.existsSync(bin)) return;
    try { fs.chmodSync(path.dirname(bin), 0o755); } catch {}
    for (const name of ['cursor-agent', 'agent']) {
      const dest = path.join('/usr/local/bin', name);
      try {
        fs.rmSync(dest, { force: true });
        fs.symlinkSync(bin, dest);
      } catch { /* non-root tests */ }
    }
  } catch { /* permission / test env */ }
}

/** Official installer ends with interactive `devin setup`: tolerate its login
 * failure (the binary is installed by then), then copy the binary into
 * /usr/local so vault users can exec it (root's $HOME is not traversable).
 */
export async function installDevinCli(): Promise<void> {
  let installError: unknown = null;
  try {
    await execFileAsync('bash', ['-lc', 'curl -fsSL https://cli.devin.ai/install.sh | bash'], {
      timeout: 180_000,
      env: process.env,
    });
  } catch (e) {
    installError = e;
  }
  const fs = await import('node:fs');
  const path = await import('node:path');
  const home = process.env.HOME || '/root';
  const binLink = path.join(home, '.local', 'bin', 'devin');
  let bin = binLink;
  try {
    bin = fs.realpathSync(binLink);
  } catch {
    if (installError) throw installError;
    return;
  }
  if (!fs.existsSync(bin)) {
    if (installError) throw installError;
    return;
  }
  try {
    const dest = path.join('/usr/local/bin', 'devin');
    fs.copyFileSync(bin, dest);
    try { fs.chmodSync(dest, 0o755); } catch {}
  } catch { /* non-root tests */ }
}

/** Official installer (GROK_BIN_DIR supported). The installer symlinks
 * /usr/local/bin/grok into root's 0700 home, which vault users cannot traverse.
 * Resolve the link and replace it with a world-executable copy so every Linux
 * user can run login. (The artifact itself is already mode 0755.)
 */
export async function normalizeGrokBinaries(
  bin: string,
  alias: string,
): Promise<void> {
  const fs = await import('node:fs');
  // The installer creates /usr/local/bin/grok -> /root/.grok/... . Root's home
  // is mode 0700, so vault users can see the link but cannot traverse to the
  // target (OCI reports "Permission denied"). Copy the artifact into /usr/local
  // instead so it is executable by every vault Linux user.
  const target = fs.existsSync(bin) ? fs.realpathSync(bin) : null;
  if (!target) return;
  for (const dest of [bin, alias]) {
    const tmp = `${dest}.asx-copy-${process.pid}`;
    try { fs.rmSync(dest, { force: true }); } catch {}
    fs.copyFileSync(target, tmp);
    fs.renameSync(tmp, dest);
    try { fs.chmodSync(dest, 0o755); } catch {}
  }
}

export async function installGrokCli(
  runInstaller: () => Promise<void> = async () => {
    await execFileAsync('bash', ['-lc', 'curl -fsSL https://x.ai/cli/install.sh | bash'], {
      timeout: 300_000,
      env: { ...process.env, GROK_BIN_DIR: '/usr/local/bin' },
    });
  },
): Promise<void> {
  let installError: unknown = null;
  try {
    await runInstaller();
  } catch (e) {
    installError = e;
  }

  const fs = await import('node:fs');
  const bin = '/usr/local/bin/grok';
  const alias = '/usr/local/bin/agent';
  try {
    await normalizeGrokBinaries(bin, alias);
  } catch (copyError) {
    if (installError) throw installError;
    // A non-root host may lack permission to normalize the symlink. Keep the
    // installer result as-is when the binary at least exists.
    if (!fs.existsSync(bin)) throw copyError;
    return;
  }
  if (!fs.existsSync(bin) && installError) throw installError;
}

/** Official installer lands in ~/.local/bin/agy; copy it where vault users can exec it. */
export async function installAgyCli(): Promise<void> {
  let installError: unknown = null;
  try {
    await execFileAsync('bash', ['-lc', 'curl -fsSL https://antigravity.google/cli/install.sh | bash'], {
      timeout: 180_000,
      env: process.env,
    });
  } catch (e) {
    installError = e;
  }
  const fs = await import('node:fs');
  const path = await import('node:path');
  const home = process.env.HOME || '/root';
  const src = path.join(home, '.local', 'bin', 'agy');
  let bin = src;
  try {
    bin = fs.realpathSync(src);
  } catch {
    if (installError) throw installError;
    return;
  }
  if (!fs.existsSync(bin)) {
    if (installError) throw installError;
    return;
  }
  try {
    const dest = path.join('/usr/local/bin', 'agy');
    fs.copyFileSync(bin, dest);
    try { fs.chmodSync(dest, 0o755); } catch {}
  } catch { /* non-root tests */ }
}

export function defaultHarnessIO(): HarnessIO {
  return { which: defaultWhich, npmInstall: defaultNpmInstall, installCursorCli, installDevinCli, installGrokCli, installAgyCli, runScript: defaultRunScript };
}

async function defaultRunScript(script: string): Promise<void> {
  await execFileAsync('sh', ['-c', script], { timeout: 300_000 });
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

  if (recipe.installer === 'cursor-cli' && io.installCursorCli) {
    await io.installCursorCli();
    const installed = await io.which(recipe.bin);
    return {
      id: recipe.id,
      bin: recipe.bin,
      skipped: false,
      path: installed || undefined,
      installed: true,
    };
  }

  if (recipe.installer === 'devin-cli' && io.installDevinCli) {
    await io.installDevinCli();
    const installed = await io.which(recipe.bin);
    return {
      id: recipe.id,
      bin: recipe.bin,
      skipped: false,
      path: installed || undefined,
      installed: true,
    };
  }

  if (recipe.installer === 'grok-cli' && io.installGrokCli) {
    await io.installGrokCli();
    const installed = await io.which(recipe.bin);
    return {
      id: recipe.id,
      bin: recipe.bin,
      skipped: false,
      path: installed || undefined,
      installed: true,
    };
  }

  if (recipe.installer === 'agy-cli' && io.installAgyCli) {
    await io.installAgyCli();
    const installed = await io.which(recipe.bin);
    return {
      id: recipe.id,
      bin: recipe.bin,
      skipped: false,
      path: installed || undefined,
      installed: true,
    };
  }

  // Generic script fallback (e.g. per-user vault installs via runScript).
  if (recipe.installScript && io.runScript) {
    await io.runScript(recipe.installScript);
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
