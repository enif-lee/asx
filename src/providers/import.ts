import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  claudeKeychainService,
  deleteKeychainPassword,
  isMacOS,
  readKeychainPassword,
} from '../platform/macos-keychain.js';
import { getLiveProfilePids } from '../platform/process.js';
import {
  AccountRecordSchema,
  assertNotAccountAlias,
  listAccounts,
  normalizeProvider,
  upsertAccount,
  type AccountRecord,
} from '../store/accounts.js';
import { atomicWriteJson, atomicWriteText, ensureDir, readJsonSafe } from '../store/fsutil.js';
import {
  getDefaultAgyTokenPath,
  getDefaultClaudeHome,
  getDefaultCodexHome,
  getProfileDir,
} from '../store/paths.js';
import { parseAgyToken, readLiveAgyToken, writeAgySnapshot } from './agy.js';
import { extractClaudeOAuth, writeClaudeProfileCredential } from './claude.js';
import { readCodexAuth } from './codex.js';
import { decodeJwtPayload } from './types.js';

export interface DiscoveredHostAccount {
  provider: 'claude' | 'codex' | 'agy' | 'grok' | 'devin' | 'pi';
  suggestedName: string;
  email?: string;
  accountUuid?: string;
  organizationUuid?: string;
  organizationName?: string;
  sourceDesc: string;
  alreadyRegisteredAs?: string;
  /** Internal payload for import execution */
  _payload: {
    rawCredential?: string;
    oauthAccount?: Record<string, unknown>;
    sourceFile?: string;
    sourceKeychainService?: string;
    claudeConfigPath?: string;
    targetRelFile?: string;
  };
}

function sanitizeAccountName(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/@.*/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/\.{2,}/g, '.')
    .slice(0, 32);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
}

function uniqueSuggestedName(base: string, provider: string): string {
  const candidate = sanitizeAccountName(base, `${provider}-host`);
  const withSuffix = candidate.includes(provider) ? candidate : `${candidate}.${provider}`;
  const taken = new Set(listAccounts().flatMap((a) => [a.name, a.alias]));
  if (!taken.has(withSuffix)) return withSuffix;
  for (let i = 2; i < 100; i++) {
    const numbered = `${withSuffix}-${i}`;
    if (!taken.has(numbered)) return numbered;
  }
  return `${provider}-${Date.now()}`;
}

function findExistingMatch(
  provider: string,
  email?: string,
  accountUuid?: string,
): string | undefined {
  const accounts = listAccounts(provider);
  if (accountUuid) {
    const byUuid = accounts.find((a) => a.identity?.accountUuid === accountUuid);
    if (byUuid) return byUuid.name;
  }
  if (email) {
    const byEmail = accounts.find((a) => a.identity?.email?.toLowerCase() === email.toLowerCase());
    if (byEmail) return byEmail.name;
  }
  return undefined;
}

/**
 * Scan host default locations for already logged-in providers.
 * Pure read-only discovery; never mutates host files or Keychain.
 */
export function discoverHostAccounts(filterProvider?: string): DiscoveredHostAccount[] {
  const home = os.homedir();
  const found: DiscoveredHostAccount[] = [];
  const normFilter = filterProvider ? normalizeProvider(filterProvider) : undefined;
  const want = (p: string) => !normFilter || normFilter === p;

  // 1. Claude (`~/.claude` + default macOS Keychain "Claude Code-credentials")
  if (want('claude')) {
    let rawCred: string | null = null;
    let sourceDesc = '';
    let sourceKeychainService: string | undefined;
    let sourceFile: string | undefined;

    if (isMacOS()) {
      try {
        const kc = readKeychainPassword(claudeKeychainService(null));
        if (kc && extractClaudeOAuth(kc)?.accessToken) {
          rawCred = kc;
          sourceKeychainService = claudeKeychainService(null);
          sourceDesc = 'macOS Keychain (Claude Code-credentials)';
        }
      } catch {
        // fallback to plaintext file
      }
    }
    const credFile = path.join(getDefaultClaudeHome(), '.credentials.json');
    if (fs.existsSync(credFile)) {
      sourceFile = credFile;
      if (!rawCred) {
        try {
          const text = fs.readFileSync(credFile, 'utf8');
          if (extractClaudeOAuth(text)?.accessToken) {
            rawCred = text;
            sourceDesc = credFile;
          }
        } catch {
          // ignore
        }
      }
    }

    if (rawCred) {
      const claudeJsonPath = path.join(home, '.claude.json');
      const cfg = readJsonSafe<any>(claudeJsonPath);
      const oauthAccount = cfg?.oauthAccount && typeof cfg.oauthAccount === 'object' ? cfg.oauthAccount : undefined;
      const oauth = extractClaudeOAuth(rawCred);
      const email = typeof oauthAccount?.emailAddress === 'string' ? oauthAccount.emailAddress : undefined;
      const accountUuid =
        typeof oauthAccount?.accountUuid === 'string'
          ? oauthAccount.accountUuid
          : oauth?.accountUuid;
      const organizationUuid =
        typeof oauthAccount?.organizationUuid === 'string'
          ? oauthAccount.organizationUuid
          : oauth?.organizationUuid;
      const organizationName =
        typeof oauthAccount?.organizationName === 'string'
          ? oauthAccount.organizationName
          : undefined;

      found.push({
        provider: 'claude',
        suggestedName: uniqueSuggestedName(email ?? 'default', 'claude'),
        email,
        accountUuid,
        organizationUuid,
        organizationName,
        sourceDesc,
        alreadyRegisteredAs: findExistingMatch('claude', email, accountUuid),
        _payload: {
          rawCredential: rawCred,
          oauthAccount,
          sourceFile,
          sourceKeychainService,
          claudeConfigPath: oauthAccount ? claudeJsonPath : undefined,
        },
      });
    }
  }

  // 2. Codex (`~/.codex/auth.json`)
  if (want('codex')) {
    const codexHome = getDefaultCodexHome();
    const authFile = path.join(codexHome, 'auth.json');
    const auth = readCodexAuth(codexHome);
    if (auth?.accessToken && fs.existsSync(authFile)) {
      found.push({
        provider: 'codex',
        suggestedName: uniqueSuggestedName(auth.email ?? 'default', 'codex'),
        email: auth.email,
        accountUuid: auth.accountId,
        sourceDesc: authFile,
        alreadyRegisteredAs: findExistingMatch('codex', auth.email, auth.accountId),
        _payload: {
          rawCredential: fs.readFileSync(authFile, 'utf8'),
          sourceFile: authFile,
          targetRelFile: 'auth.json',
        },
      });
    }
  }

  // 3. Agy (macOS Keychain gemini/antigravity + ~/.gemini/antigravity-cli/antigravity-oauth-token)
  if (want('agy')) {
    const live = readLiveAgyToken();
    const parsed = parseAgyToken(live);
    if (live && parsed?.accessToken) {
      found.push({
        provider: 'agy',
        suggestedName: uniqueSuggestedName(parsed.email ?? 'default', 'agy'),
        email: parsed.email,
        sourceDesc: isMacOS() ? 'macOS Keychain (gemini/antigravity)' : getDefaultAgyTokenPath(),
        alreadyRegisteredAs: findExistingMatch('agy', parsed.email),
        _payload: { rawCredential: live },
      });
    }
  }

  // 4. Grok (`~/.grok/auth.json` or `credentials.json`)
  if (want('grok')) {
    for (const name of ['auth.json', 'credentials.json']) {
      const candidate = path.join(home, '.grok', name);
      if (!fs.existsSync(candidate)) continue;
      const raw = fs.readFileSync(candidate, 'utf8');
      const data = readJsonSafe<any>(candidate);
      if (data && typeof data === 'object') {
        const key =
          typeof data.key === 'string'
            ? data.key
            : (Object.values(data).find((v: any) => v && typeof v === 'object' && typeof v.key === 'string') as any)?.key;
        if (key) {
          const claims = decodeJwtPayload(key);
          const email = typeof claims?.email === 'string' ? claims.email : undefined;
          found.push({
            provider: 'grok',
            suggestedName: uniqueSuggestedName(email ?? 'default', 'grok'),
            email,
            sourceDesc: candidate,
            alreadyRegisteredAs: findExistingMatch('grok', email),
            _payload: {
              rawCredential: raw,
              sourceFile: candidate,
              targetRelFile: name,
            },
          });
          break;
        }
      }
    }
  }

  // 5. Devin (`~/.local/share/devin/credentials.toml`)
  if (want('devin')) {
    const xdgData = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
    const candidate = path.join(xdgData, 'devin', 'credentials.toml');
    if (fs.existsSync(candidate)) {
      const raw = fs.readFileSync(candidate, 'utf8');
      const emailMatch = raw.match(/(?:user_)?email\s*=\s*"([^"]+)"/);
      const email = emailMatch?.[1];
      found.push({
        provider: 'devin',
        suggestedName: uniqueSuggestedName(email ?? 'default', 'devin'),
        email,
        sourceDesc: candidate,
        alreadyRegisteredAs: findExistingMatch('devin', email),
        _payload: {
          rawCredential: raw,
          sourceFile: candidate,
          targetRelFile: path.join('data', 'devin', 'credentials.toml'),
        },
      });
    }
  }

  // 6. Pi (`~/.pi/agent/auth.json`)
  if (want('pi')) {
    const candidate = path.join(home, '.pi', 'agent', 'auth.json');
    if (fs.existsSync(candidate)) {
      found.push({
        provider: 'pi',
        suggestedName: uniqueSuggestedName('default', 'pi'),
        sourceDesc: candidate,
        alreadyRegisteredAs: listAccounts('pi')[0]?.name,
        _payload: {
          rawCredential: fs.readFileSync(candidate, 'utf8'),
          sourceFile: candidate,
          targetRelFile: 'auth.json',
        },
      });
    }
  }

  return found;
}

export interface ImportAccountOptions {
  accountName?: string;
  /** Default: true (move credential to isolated profile and clean host default to prevent refresh-token collisions). */
  move?: boolean;
  label?: string;
}

export function importDiscoveredAccount(
  item: DiscoveredHostAccount,
  options: ImportAccountOptions = {},
): { record: AccountRecord; moved: boolean; warning?: string } {
  const move = options.move !== false;
  const accountName = options.accountName?.trim() || item.suggestedName;

  // Validate accountName BEFORE creating any directories or writing files
  const nameCheck = AccountRecordSchema.shape.name.safeParse(accountName);
  if (!nameCheck.success) {
    throw new Error(`Invalid account name "${accountName}": ${nameCheck.error.issues[0]?.message ?? 'invalid format'}`);
  }
  assertNotAccountAlias(accountName);
  const existing = listAccounts().find((a) => a.name === accountName);
  if (existing) {
    throw new Error(`Account "${accountName}" already exists (provider: ${existing.provider}). Choose a different name.`);
  }

  const profileDir = getProfileDir(item.provider, accountName);
  ensureDir(profileDir, 0o700);

  if (item.provider === 'agy') {
    if (!item._payload.rawCredential) throw new Error('Missing agy token payload');
    writeAgySnapshot(profileDir, item._payload.rawCredential, true);
    const record = upsertAccount(
      {
        name: accountName,
        provider: 'agy',
        kind: 'single_slot',
        label: options.label ?? item.email,
        profileDir,
        identity: { email: item.email },
      },
      { setActive: true },
    );
    // Agy is single-slot: keep live slot active (snapshot only)
    return { record, moved: false };
  }

  if (item.provider === 'claude') {
    if (!item._payload.rawCredential) throw new Error('Missing Claude credential payload');
    if (move) {
      const sourceHome = item._payload.sourceFile
        ? path.dirname(item._payload.sourceFile)
        : getDefaultClaudeHome();
      const livePids = getLiveProfilePids(sourceHome);
      if (livePids.length > 0) {
        throw new Error(
          `Default Claude Code session is currently running (PID: ${livePids.join(', ')}). Exit it first or pass --copy.`,
        );
      }
    }
    // 1. Write to isolated profile first (never delete source before target is safely persisted)
    writeClaudeProfileCredential(profileDir, item._payload.rawCredential);
    if (item._payload.oauthAccount) {
      atomicWriteJson(
        path.join(profileDir, '.claude.json'),
        { oauthAccount: item._payload.oauthAccount },
        0o600,
      );
    }

    const record = upsertAccount(
      {
        name: accountName,
        provider: 'claude',
        kind: 'native_profile',
        label: options.label ?? item.email,
        profileDir,
        identity: {
          email: item.email,
          accountUuid: item.accountUuid,
          organizationUuid: item.organizationUuid,
          organizationName: item.organizationName,
        },
      },
      { setActive: true },
    );

    // 2. Clean host default credential when moving (prevents one-time refresh token collision)
    let moved = false;
    let warn: string | undefined;
    if (move) {
      let allCleared = true;
      if (item._payload.sourceKeychainService && isMacOS()) {
        if (!deleteKeychainPassword(item._payload.sourceKeychainService)) {
          allCleared = false;
          warn = 'Could not delete host macOS Keychain item (locked?); credential was copied instead of moved.';
        }
      }
      if (item._payload.sourceFile && fs.existsSync(item._payload.sourceFile)) {
        try {
          fs.unlinkSync(item._payload.sourceFile);
        } catch {
          allCleared = false;
          warn = warn ?? `Could not remove ${item._payload.sourceFile}`;
        }
      }
      if (allCleared && item._payload.claudeConfigPath && fs.existsSync(item._payload.claudeConfigPath)) {
        const cfg = readJsonSafe<Record<string, unknown>>(item._payload.claudeConfigPath);
        if (cfg && 'oauthAccount' in cfg) {
          delete cfg.oauthAccount;
          atomicWriteJson(item._payload.claudeConfigPath, cfg, 0o600);
        }
      }
      moved = allCleared;
    }
    return { record, moved, warning: warn };
  }

  // Generic file-based native profiles: codex, grok, devin, pi
  const rel = item._payload.targetRelFile ?? 'auth.json';
  const targetPath = path.join(profileDir, rel);
  if (!item._payload.rawCredential) throw new Error(`Missing credential payload for ${item.provider}`);
  atomicWriteText(targetPath, item._payload.rawCredential, 0o600);

  const record = upsertAccount(
    {
      name: accountName,
      provider: item.provider,
      kind: 'native_profile',
      label: options.label ?? item.email,
      profileDir,
      identity: {
        email: item.email,
        accountUuid: item.accountUuid,
      },
    },
    { setActive: true },
  );

  let moved = false;
  if (move && item._payload.sourceFile && fs.existsSync(item._payload.sourceFile)) {
    try {
      fs.unlinkSync(item._payload.sourceFile);
      moved = true;
    } catch {
      // keep moved=false if unlink failed
    }
  }
  return { record, moved };
}
