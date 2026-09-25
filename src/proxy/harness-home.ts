import fs from 'node:fs';
import path from 'node:path';
import { dlog } from '../utils/log.js';

/** Scratch dirs created by inject/launch — never treat these as the user's real harness home. */
const ASX_SCRATCH_RE = /(?:^|[\\/])(?:asx-gw-|asx-(?:codex|grok|claude|pi|agy|cursor|devin)(?:-xdg)?-)/;

/** Auth / credential files. Never symlink or copy into the scratch home. */
export const HARNESS_AUTH_FILES = [
  'auth.json',
  'credentials.json',
  '.credentials.json',
  'credentials.toml',
  'oauth_creds.json',
  'antigravity-oauth-token',
] as const;

/**
 * Files ASX must control. Copy from the user home (if present), then overwrite
 * the keys we inject. Never symlink — a symlink would write ASX overrides
 * back into the user's profile.
 */
export const HARNESS_OVERRIDE_FILES = [
  'config.toml',
  'config.json',
  'settings.json',
  'models.json',
  'cli-config.json',
] as const;

/** Stale first-party catalogs that would fight grok allowed_models. */
const HARNESS_SKIP_CACHE = ['models_cache.json', 'settings_cache.json'] as const;

export function isAsxScratchPath(p: string): boolean {
  return ASX_SCRATCH_RE.test(p);
}

/**
 * Resolve the user's real harness home. Only `env.HOME` / `env[envKey]` count —
 * never `os.homedir()`, so unit tests with an empty env do not attach the
 * developer profile.
 */
export function resolveUserHarnessHome(
  env: NodeJS.ProcessEnv,
  envKey: string | undefined,
  fallbackRel: string,
): string | undefined {
  if (envKey) {
    const raw = (env[envKey] || '').trim();
    if (raw && !isAsxScratchPath(raw)) return path.resolve(raw);
  }
  const home = (env.HOME || '').trim();
  if (!home || isAsxScratchPath(home)) return undefined;
  return path.join(home, fallbackRel);
}

function shouldSkipName(name: string, extraSkip: Set<string>): boolean {
  if (extraSkip.has(name)) return true;
  if ((HARNESS_AUTH_FILES as readonly string[]).includes(name)) return true;
  if ((HARNESS_SKIP_CACHE as readonly string[]).includes(name)) return true;
  if (name.endsWith('.lock') || name.endsWith('.sock')) return true;
  return false;
}

export interface ShareHarnessHomeOptions {
  /** Extra basenames to skip (in addition to auth/cache/locks). */
  skip?: string[];
  /**
   * Directories the harness writes session state into. Created in the user
   * home first so they are shared (symlinked) instead of living only in the
   * scratch home, which is deleted when the launch ends.
   */
  ensureDirs?: string[];
  /** Basenames matching this are never linked or copied. */
  skipPattern?: RegExp;
  /** Basenames to copy (not symlink). Defaults to HARNESS_OVERRIDE_FILES. */
  override?: string[];
}

/**
 * Populate `scratchHome` from `userHome`:
 * - sessions / hooks / skills / plugins / … → symlink
 * - config.toml / settings.json / … → copy (caller then overwrites)
 * - auth / credentials → omit
 *
 * `fs.rmSync(scratchHome, { recursive: true })` removes the links, not the
 * user's targets.
 */
export function shareHarnessHome(
  userHome: string | undefined,
  scratchHome: string,
  opts: ShareHarnessHomeOptions = {},
): void {
  fs.mkdirSync(scratchHome, { recursive: true });
  try { fs.chmodSync(scratchHome, 0o700); } catch {}
  if (!userHome) return;
  let userStat: fs.Stats;
  try { userStat = fs.statSync(userHome); } catch { return; }
  if (!userStat.isDirectory()) return;

  try {
    if (fs.realpathSync(userHome) === fs.realpathSync(scratchHome)) return;
  } catch {}

  for (const name of opts.ensureDirs || []) {
    try { fs.mkdirSync(path.join(userHome, name), { recursive: true, mode: 0o700 }); } catch {}
  }

  const extraSkip = new Set(opts.skip || []);
  const override = new Set(opts.override || [...HARNESS_OVERRIDE_FILES]);

  let names: string[];
  try { names = fs.readdirSync(userHome); } catch { return; }

  for (const name of names) {
    if (shouldSkipName(name, extraSkip) || override.has(name) || opts.skipPattern?.test(name)) continue;
    const src = path.join(userHome, name);
    const dest = path.join(scratchHome, name);
    if (fs.existsSync(dest)) continue;
    try {
      fs.symlinkSync(src, dest);
    } catch (e: any) {
      dlog(`[asx-proxy] share symlink ${src} -> ${dest}: ${e?.message || e}`);
    }
  }

  for (const name of override) {
    const src = path.join(userHome, name);
    const dest = path.join(scratchHome, name);
    if (!fs.existsSync(src) || fs.existsSync(dest)) continue;
    try {
      const st = fs.statSync(src);
      if (!st.isFile()) continue;
      fs.copyFileSync(src, dest);
      try { fs.chmodSync(dest, 0o600); } catch {}
    } catch (e: any) {
      dlog(`[asx-proxy] share copy ${src} -> ${dest}: ${e?.message || e}`);
    }
  }
}

export function isSymlinkTo(dest: string, expectedTarget: string): boolean {
  try {
    if (!fs.lstatSync(dest).isSymbolicLink()) return false;
    return path.resolve(path.dirname(dest), fs.readlinkSync(dest)) === path.resolve(expectedTarget);
  } catch {
    return false;
  }
}

type TomlSection = { header: string | null; lines: string[] };

function parseTomlSections(text: string): TomlSection[] {
  const sections: TomlSection[] = [{ header: null, lines: [] }];
  for (const line of text.split(/\r?\n/)) {
    if (/^\[{1,2}[^\]]+\]{1,2}\s*$/.test(line)) {
      sections.push({ header: line.trim(), lines: [] });
    } else {
      sections[sections.length - 1].lines.push(line);
    }
  }
  return sections;
}

function serializeTomlSections(sections: TomlSection[]): string {
  const chunks: string[] = [];
  for (const sec of sections) {
    if (sec.header) chunks.push(sec.header);
    const body = sec.lines.join('\n').replace(/\n+$/, '');
    if (body) chunks.push(body);
    else if (!sec.header) continue;
  }
  return chunks.join('\n').replace(/\n+$/, '') + '\n';
}

function upsertKeyLines(lines: string[], keys: Record<string, string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const m = line.match(/^([A-Za-z0-9_-]+)\s*=/);
    if (m && Object.prototype.hasOwnProperty.call(keys, m[1])) {
      if (!seen.has(m[1])) {
        out.push(`${m[1]} = ${keys[m[1]]}`);
        seen.add(m[1]);
      }
      continue;
    }
    out.push(line);
  }
  const missing = Object.entries(keys).filter(([k]) => !seen.has(k)).map(([k, v]) => `${k} = ${v}`);
  if (!missing.length) return out;
  const insertAt = out.findIndex((l) => l.trim() !== '');
  const idx = insertAt < 0 ? out.length : insertAt;
  return [...out.slice(0, idx), ...missing, ...out.slice(idx)];
}

function headerForTable(name: string): string {
  return `[${name}]`;
}

/**
 * Merge key=value overlays into existing TOML.
 * `tables` keys are inner table names (`models`, `ui`, `model."id"`).
 * `replaceTables` replaces a table body wholesale (used for `[model."virtual id"]`).
 * Unknown tables in `src` are kept in order, including `[[array]]` tables.
 */
export function overlayToml(
  src: string,
  opts: {
    preamble?: Record<string, string>;
    tables?: Record<string, Record<string, string>>;
    replaceTables?: Record<string, Record<string, string>>;
  },
): string {
  const sections = parseTomlSections(src || '');
  if (opts.preamble && Object.keys(opts.preamble).length) {
    const pre = sections[0];
    pre.lines = upsertKeyLines(pre.lines, opts.preamble);
  }

  const used = new Set<string>();
  for (const sec of sections) {
    if (!sec.header) continue;
    const inner = sec.header.replace(/^\[+/, '').replace(/\]+$/, '');
    const replace = opts.replaceTables?.[inner];
    if (replace) {
      sec.lines = Object.entries(replace).map(([k, v]) => `${k} = ${v}`);
      used.add(inner);
      continue;
    }
    const patch = opts.tables?.[inner];
    if (patch) {
      sec.lines = upsertKeyLines(sec.lines, patch);
      used.add(inner);
    }
  }

  const addTable = (inner: string, keys: Record<string, string>) => {
    if (used.has(inner)) return;
    sections.push({
      header: headerForTable(inner),
      lines: Object.entries(keys).map(([k, v]) => `${k} = ${v}`),
    });
    used.add(inner);
  };
  for (const [inner, keys] of Object.entries(opts.tables || {})) addTable(inner, keys);
  for (const [inner, keys] of Object.entries(opts.replaceTables || {})) addTable(inner, keys);

  return serializeTomlSections(sections);
}

export function overlayJsonObject(base: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const out = (base && typeof base === 'object' && !Array.isArray(base))
    ? { ...(base as Record<string, unknown>) }
    : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = { ...(out[k] as Record<string, unknown>), ...(v as Record<string, unknown>) };
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function readJsonFile(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

export function writeJsonFile(file: string, value: unknown): void {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

export function readTextIfExists(file: string): string {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}
