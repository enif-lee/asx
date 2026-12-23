import fs from 'node:fs';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import {
  claudeKeychainService,
  deleteKeychainPassword,
  isMacOS,
  readKeychainPassword,
} from '../platform/macos-keychain.js';
import { getLiveProfilePids } from '../platform/process.js';
import {
  assertNotAccountAlias,
  registrationProfile,
  withRegistrationGuard,
  getAccount,
  listAccounts,
  normalizeProvider,
  upsertAccount,
  type AccountRecord,
} from '../store/accounts.js';
import { atomicWriteJson, readJsonSafe } from '../store/fsutil.js';
import {
  getDefaultAgyTokenPath,
  getDefaultClaudeHome,
  getDefaultCodexHome,
  getProfileDir,
} from '../store/paths.js';
import { importAgySlot, parseAgyToken, readLiveAgyToken } from './agy.js';
import { extractClaudeOAuth } from './claude.js';
import { commitFiles, readOptional } from './login.js';
import { parseDevinCredentials, validPiAuth } from './other-native.js';
import { parseCodexAuthJson } from './codex.js';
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
    const byEmail = accounts.find((a) => (!accountUuid || !a.identity?.accountUuid) &&
      a.identity?.email?.toLowerCase() === email.toLowerCase());
    if (byEmail) return byEmail.name;
  }
  return undefined;
}

function parseCredential(raw: string | null): any {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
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
        if (kc && extractClaudeOAuth(kc)?.accessToken?.trim()) {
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
      if (!rawCred || readOptional(credFile) === rawCred) sourceFile = credFile;
      if (!rawCred) {
        try {
          const text = fs.readFileSync(credFile, 'utf8');
          if (extractClaudeOAuth(text)?.accessToken?.trim()) {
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
          claudeConfigPath: oauthAccount && (!fs.existsSync(credFile) || sourceFile) ? claudeJsonPath : undefined,
        },
      });
    }
  }

  // 2. Codex (`~/.codex/auth.json`)
  if (want('codex')) {
    const codexHome = getDefaultCodexHome();
    const authFile = path.join(codexHome, 'auth.json');
    const raw = readOptional(authFile);
    const auth = parseCodexAuthJson(parseCredential(raw));
    if (raw && auth?.accessToken) {
      found.push({
        provider: 'codex',
        suggestedName: uniqueSuggestedName(auth.email ?? 'default', 'codex'),
        email: auth.email,
        accountUuid: auth.accountId,
        sourceDesc: authFile,
        alreadyRegisteredAs: findExistingMatch('codex', auth.email, auth.accountId),
        _payload: {
          rawCredential: raw,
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
      const data = parseCredential(raw);
      if (data && typeof data === 'object') {
        const key =
          typeof data.key === 'string'
            ? data.key
            : (Object.values(data).find((v: any) => v && typeof v === 'object' && typeof v.key === 'string') as any)?.key;
        if (key?.trim()) {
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
      const creds = parseDevinCredentials(raw);
      if (creds) {
        const email = creds.email ?? creds.user_email;
        found.push({
          provider: 'devin',
          suggestedName: uniqueSuggestedName(email ?? 'default', 'devin'),
          email,
          sourceDesc: candidate,
          alreadyRegisteredAs: findExistingMatch('devin', email),
          _payload: { rawCredential: raw, sourceFile: candidate, targetRelFile: 'data/devin/credentials.toml' },
        });
      }
    }
  }

  // 6. Pi uses a map of provider credentials, not a single user identity.
  if (want('pi')) {
    const candidate = path.join(home, '.pi', 'agent', 'auth.json');
    const raw = readOptional(candidate);
    const data = parseCredential(raw);
    if (raw && validPiAuth(data)) {
      const match = listAccounts('pi').find(account => {
        const dir = account.profileDir ?? getProfileDir('pi', account.name);
        return isDeepStrictEqual(readJsonSafe(path.join(dir, 'auth.json')), data);
      });
      found.push({
        provider: 'pi',
        suggestedName: uniqueSuggestedName('default', 'pi'),
        sourceDesc: candidate,
        alreadyRegisteredAs: match?.name,
        _payload: { rawCredential: raw, sourceFile: candidate, targetRelFile: 'auth.json' },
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
  const accountName = options.accountName?.trim() || item.suggestedName;
  return withRegistrationGuard(accountName, () => {
    assertNotAccountAlias(accountName);
    if (getAccount(accountName)) throw new Error('Account already exists. Choose a different name.');
    const { rawCredential, sourceFile, sourceKeychainService, claudeConfigPath, oauthAccount } = item._payload;
    if (!rawCredential) throw new Error(`Missing credential payload for ${item.provider}`);
    if (item.provider === 'agy') {
      return { record: importAgySlot(accountName, rawCredential, options.label), moved: false };
    }
    const move = options.move !== false;
    if (move && item.provider === 'claude') {
      const sourceHome = sourceFile ? path.dirname(sourceFile) : getDefaultClaudeHome();
      if (getLiveProfilePids(sourceHome).length) throw new Error('Exit running Claude sessions or use --copy.');
    }
    if (item.provider === 'devin' && !parseDevinCredentials(rawCredential)) {
      throw new Error('Invalid Devin credential');
    }
    if (item.provider === 'pi' && !validPiAuth(parseCredential(rawCredential))) {
      throw new Error('Invalid Pi credential');
    }
    const unchanged = () =>
      (!sourceFile || readOptional(sourceFile) === rawCredential) &&
      (!sourceKeychainService || readKeychainPassword(sourceKeychainService) === rawCredential);
    if (!unchanged()) throw new Error('Host login changed during import. Retry import.');

    const profileDir = registrationProfile(item.provider, accountName);
    const files: Record<string, string> = {};
    if (item.provider === 'claude') {
      if (isMacOS() && readKeychainPassword(claudeKeychainService(profileDir))) {
        throw new Error('Target profile already has a Keychain credential. Choose a different name.');
      }
      files['.credentials.json'] = rawCredential;
      if (oauthAccount) files['.claude.json'] = JSON.stringify({ oauthAccount });
    } else {
      const file = item.provider === 'devin' ? 'data/devin/credentials.toml' :
        item.provider === 'grok' && item._payload.targetRelFile === 'credentials.json' ? 'credentials.json' : 'auth.json';
      files[file] = rawCredential;
    }
    const record = commitFiles(profileDir, files, () => upsertAccount({
      name: accountName, provider: item.provider, kind: 'native_profile', profileDir,
      label: options.label ?? item.email,
      identity: {
        email: item.email, accountUuid: item.accountUuid,
        organizationUuid: item.organizationUuid, organizationName: item.organizationName,
      },
    }, { setActive: true }));

    if (!move) return { record, moved: false };
    // Only remove the exact credentials that were persisted, never a concurrent
    // rotation, another file shadowed by Keychain, or a different OAuth account.
    try {
      if (!unchanged()) throw new Error('Host credential changed');
      if (sourceKeychainService && !deleteKeychainPassword(sourceKeychainService)) {
        throw new Error('Could not remove the host Keychain item');
      }
      if (sourceFile) {
        if (readOptional(sourceFile) !== rawCredential) throw new Error('Host credential changed');
        fs.unlinkSync(sourceFile);
      }
      if (claudeConfigPath) {
        const cfg = readJsonSafe<Record<string, unknown>>(claudeConfigPath);
        if (cfg && isDeepStrictEqual(cfg.oauthAccount, oauthAccount)) {
          delete cfg.oauthAccount;
          atomicWriteJson(claudeConfigPath, cfg);
        }
      }
      return { record, moved: Boolean(sourceFile || sourceKeychainService) };
    } catch (error: any) {
      return { record, moved: false, warning: `Profile saved. Host cleanup incomplete: ${error.message}` };
    }
  });
}
