import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { atomicWriteJson } from './fsutil.js';
import { withDirLockSync } from './lock.js';
import { getAccountsPath, getLocksDir, getProfileDir } from './paths.js';

export const SUPPORTED_PROVIDERS = [
  'claude',
  'codex',
  'agy',
  'grok',
  'devin',
  'pi',
  'zai',
] as const;

export type KnownProvider = (typeof SUPPORTED_PROVIDERS)[number];

export const AccountKindSchema = z.enum(['native_profile', 'single_slot', 'env_key']);
export type AccountKind = z.infer<typeof AccountKindSchema>;

export const AccountIdentitySchema = z.object({
  email: z.string().optional(),
  accountUuid: z.string().optional(),
  organizationUuid: z.string().optional(),
  organizationName: z.string().optional(),
});

export const EnvConfigSchema = z.object({
  apiKey: z.string().min(1),
  baseUrl: z.string().optional(),
  targetHarness: z.enum(['claude', 'codex']).default('claude'),
  env: z.record(z.string(), z.string()).optional(),
  quotaUrl: z.string().optional(),
});

export const aliasSchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/, 'Invalid launch shortcut');

export const AccountRecordSchema = z.object({
  name: z
    .string()
    .min(1)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Account name must start with a letter or digit and only contain letters, digits, ., _, -')
    .refine((s) => s !== '.' && s !== '..' && !s.includes('..'), 'Invalid account name'),
  provider: z.string().min(1),
  kind: AccountKindSchema,
  label: z.string().optional(),
  alias: aliasSchema.optional(),
  sessions: z.enum(['isolated', 'shared']).optional(),
  addedAt: z.string(),
  credentialId: z.string().optional(),
  disabled: z.boolean().optional(),
  priority: z.number().int().optional(),
  profileDir: z.string().optional(),
  identity: AccountIdentitySchema.optional(),
  envConfig: EnvConfigSchema.optional(),
});

export type AccountRecord = z.infer<typeof AccountRecordSchema>;

const AccountsFileSchema = z.object({
  version: z.number().default(2),
  active: z.record(z.string(), z.string()).default({}),
  accounts: z.array(AccountRecordSchema).default([]),
});

export type AccountsFile = z.infer<typeof AccountsFileSchema>;

export function normalizeProvider(provider: string): string {
  const p = provider.trim().toLowerCase();
  if (p === 'claude-code' || p === 'claudecode') return 'claude';
  if (p === 'antigravity') return 'agy';
  if (p === 'z.ai' || p === 'z-ai') return 'zai';
  return p;
}

function accountsLockDir(): string {
  return path.join(getLocksDir(), 'accounts.lock');
}

function loadFileUnlocked(): AccountsFile {
  const filePath = getAccountsPath();
  if (!fs.existsSync(filePath)) return { version: 2, active: {}, accounts: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err: any) {
    throw new Error(`Failed to parse ${filePath}: ${err?.message ?? err}. Refusing to overwrite.`);
  }
  const parsed = AccountsFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid schema in ${filePath}: ${parsed.error.message}. Refusing to overwrite.`);
  }
  return parsed.data;
}

function saveFileUnlocked(data: AccountsFile): void {
  const names = new Set(data.accounts.map((a) => a.name));
  for (const { alias } of data.accounts) {
    if (!alias) continue;
    if (names.has(alias)) throw new Error(`Account name or alias "${alias}" is already in use`);
    names.add(alias);
  }
  atomicWriteJson(getAccountsPath(), data, 0o600);
}

export function loadAccountsFile(provider?: string): AccountsFile {
  const data = loadFileUnlocked();
  if (provider) {
    const norm = normalizeProvider(provider);
    data.accounts = data.accounts.filter((a) => normalizeProvider(a.provider) === norm);
  }
  return data;
}

export function listAccounts(provider?: string): AccountRecord[] {
  return loadAccountsFile(provider).accounts;
}

export function accountHarness(account: AccountRecord): string {
  return account.kind === 'env_key' ? account.envConfig?.targetHarness ?? 'claude' : normalizeProvider(account.provider);
}

export function assertNotAccountAlias(name: string): void {
  if (listAccounts().some((a) => a.alias === name)) {
    throw new Error(`Account alias "${name}" is already in use`);
  }
}

export function getAccount(name: string, provider?: string): AccountRecord | undefined {
  const data = loadFileUnlocked();
  if (provider) {
    const norm = normalizeProvider(provider);
    return data.accounts.find((a) => a.name === name && normalizeProvider(a.provider) === norm);
  }
  return data.accounts.find((a) => a.name === name);
}

export function getActiveAccountName(provider: string, active = loadFileUnlocked().active): string | undefined {
  const norm = normalizeProvider(provider);
  return active[norm];
}

export function setActiveAccount(provider: string, name: string): void {
  const norm = normalizeProvider(provider);
  withDirLockSync(accountsLockDir(), () => {
    const data = loadFileUnlocked();
    const exists = data.accounts.some((a) => a.name === name && normalizeProvider(a.provider) === norm);
    if (!exists) {
      throw new Error(`Account "${name}" for provider "${norm}" not found`);
    }
    data.active[norm] = name;
    saveFileUnlocked(data);
  });
}

export function registrationLock(name: string): string {
  AccountRecordSchema.shape.name.parse(name);
  return path.join(getLocksDir(), `registration-${name}.lock`);
}

export function registrationInProgress(name: string): boolean {
  const lock = fs.statSync(registrationLock(name), { throwIfNoEntry: false });
  return !!lock && Date.now() - lock.mtimeMs <= 15_000;
}

export function withRegistrationGuard<T>(name: string, fn: () => T): T {
  return withDirLockSync(registrationLock(name), fn, 0, 15_000);
}

export function validateRegistration(provider: string, name: string, kind: AccountKind): AccountRecord | undefined {
  const valid = AccountRecordSchema.shape.name.safeParse(name);
  if (!valid.success) throw new Error(`Invalid account name "${name}": ${valid.error.issues[0]?.message}`);
  assertNotAccountAlias(name);
  const existing = getAccount(name);
  if (existing && (existing.provider !== normalizeProvider(provider) || existing.kind !== kind)) {
    throw new Error(`Account "${name}" already belongs to ${existing.provider} (${existing.kind}). Choose another name.`);
  }
  return existing;
}

export function registrationProfile(provider: string, name: string, existing?: AccountRecord): string {
  const dir = existing?.profileDir ?? getProfileDir(provider, name);
  // A rename keeps the original directory (and its path-derived macOS Keychain service).
  const other = listAccounts().find(a => a.name !== name &&
    (a.profileDir ?? getProfileDir(a.provider, a.name)) === dir);
  if (existing) {
    if (other) throw new Error(`Profile is also used by "${other.name}". Cannot safely replace credentials.`);
    return dir;
  }
  return other || fs.existsSync(dir) ? `${dir}-${crypto.randomUUID()}` : dir;
}

export function checkIdentity(existing: AccountRecord | undefined, identity: AccountRecord['identity']): void {
  const prior = existing?.identity;
  if (!prior) return;
  if ((prior.accountUuid || prior.email) &&
      !(prior.accountUuid && identity?.accountUuid) && !(prior.email && identity?.email)) {
    throw new Error(`Cannot verify the identity for "${existing.name}". Use a new account name.`);
  }
  if ((prior.accountUuid && identity?.accountUuid && prior.accountUuid !== identity.accountUuid) ||
      (prior.organizationUuid && identity?.organizationUuid && prior.organizationUuid !== identity.organizationUuid) ||
      (prior.email && identity?.email && prior.email.toLowerCase() !== identity.email.toLowerCase())) {
    throw new Error(`Different identity for "${existing.name}". Use a new account name to keep sessions separate.`);
  }
}

export function upsertAccount(
  input: Omit<AccountRecord, 'addedAt'> & { addedAt?: string },
  options: { setActive?: boolean } = {},
): AccountRecord {
  const normProvider = normalizeProvider(input.provider);
  return withDirLockSync(accountsLockDir(), () => {
    const data = loadFileUnlocked();
    const conflict = data.accounts.find(
      (a) => a.name === input.name && normalizeProvider(a.provider) !== normProvider,
    );
    if (conflict) {
      throw new Error(
        `Account name "${input.name}" is already used by provider "${conflict.provider}". Names must be globally unique.`,
      );
    }

    const existing = data.accounts.find(
      (a) => a.name === input.name && normalizeProvider(a.provider) === normProvider,
    );
    if (existing && existing.kind !== input.kind) throw new Error(`Cannot change the kind of account "${input.name}".`);
    checkIdentity(existing, input.identity);
    const record = AccountRecordSchema.parse({
      ...input,
      credentialId: crypto.randomUUID(),
      disabled: input.disabled ?? existing?.disabled,
      priority: input.priority ?? existing?.priority,
      label: input.label ?? existing?.label ?? input.identity?.email,
      identity: existing?.identity ? { ...existing.identity, ...Object.fromEntries(
        Object.entries(input.identity ?? {}).filter(([, v]) => v !== undefined),
      ) } : input.identity,
      provider: normProvider,
      alias: input.alias ?? existing?.alias,
      sessions: input.sessions ?? existing?.sessions,
      addedAt: input.addedAt ?? existing?.addedAt ?? new Date().toISOString(),
    });

    if (existing) data.accounts[data.accounts.indexOf(existing)] = record;
    else data.accounts.push(record);
    if (options.setActive || !data.active[normProvider]) {
      data.active[normProvider] = record.name;
    }
    saveFileUnlocked(data);
    return record;
  });
}

export function updateAccount(
  name: string,
  mutator: (record: AccountRecord) => AccountRecord,
): AccountRecord {
  return withDirLockSync(accountsLockDir(), () => {
    const data = loadFileUnlocked();
    const idx = data.accounts.findIndex((a) => a.name === name);
    if (idx === -1) throw new Error(`Account "${name}" not found`);
    const updated = AccountRecordSchema.parse(mutator(data.accounts[idx]!));
    data.accounts[idx] = updated;
    saveFileUnlocked(data);
    return updated;
  });
}

export function removeAccount(name: string): AccountRecord | null {
  return withRegistrationGuard(name, () => withDirLockSync(accountsLockDir(), () => {
    const data = loadFileUnlocked();
    const idx = data.accounts.findIndex((a) => a.name === name);
    if (idx === -1) return null;
    const [removed] = data.accounts.splice(idx, 1);
    const prov = normalizeProvider(removed!.provider);
    if (data.active[prov] === name) {
      // Selecting a different agy account requires a real slot switch.
      const next = removed!.kind === 'single_slot' ? undefined :
        data.accounts.find((a) => normalizeProvider(a.provider) === prov && !a.disabled);
      if (next) data.active[prov] = next.name;
      else delete data.active[prov];
    }
    saveFileUnlocked(data);
    return removed!;
  }));
}

export function renameAccount(oldName: string, newName: string): AccountRecord {
  if (!oldName || !newName || oldName === newName) {
    throw new Error('New account name must be non-empty and different from the current name.');
  }
  return withRegistrationGuard(oldName, () => withRegistrationGuard(newName, () => withDirLockSync(accountsLockDir(), () => {
    const data = loadFileUnlocked();
    const idx = data.accounts.findIndex((a) => a.name === oldName);
    if (idx === -1) throw new Error(`Account "${oldName}" not found`);
    if (data.accounts.some((a) => a.name === newName)) {
      throw new Error(`Account name "${newName}" already exists`);
    }
    const updated = AccountRecordSchema.parse({
      ...data.accounts[idx]!,
      name: newName,
      profileDir: data.accounts[idx]!.profileDir ?? getProfileDir(data.accounts[idx]!.provider, oldName),
    });
    data.accounts[idx] = updated;
    const prov = normalizeProvider(updated.provider);
    if (data.active[prov] === oldName) {
      data.active[prov] = newName;
    }
    saveFileUnlocked(data);
    return updated;
  })));
}
