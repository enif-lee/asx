import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { atomicWriteJson } from './fsutil.js';
import { withDirLockSync } from './lock.js';
import { getAccountsPath, getLocksDir } from './paths.js';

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
  addedAt: z.string(),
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
    const record = AccountRecordSchema.parse({
      ...input,
      provider: normProvider,
      alias: input.alias ?? existing?.alias,
      addedAt: input.addedAt ?? existing?.addedAt ?? new Date().toISOString(),
    });

    data.accounts = data.accounts.filter((a) => a.name !== record.name);
    data.accounts.push(record);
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
  return withDirLockSync(accountsLockDir(), () => {
    const data = loadFileUnlocked();
    const idx = data.accounts.findIndex((a) => a.name === name);
    if (idx === -1) return null;
    const [removed] = data.accounts.splice(idx, 1);
    const prov = normalizeProvider(removed!.provider);
    if (data.active[prov] === name) {
      const next = data.accounts.find((a) => normalizeProvider(a.provider) === prov);
      if (next) data.active[prov] = next.name;
      else delete data.active[prov];
    }
    saveFileUnlocked(data);
    return removed!;
  });
}

export function renameAccount(oldName: string, newName: string): AccountRecord {
  if (!oldName || !newName || oldName === newName) {
    throw new Error('New account name must be non-empty and different from the current name.');
  }
  return withDirLockSync(accountsLockDir(), () => {
    const data = loadFileUnlocked();
    const idx = data.accounts.findIndex((a) => a.name === oldName);
    if (idx === -1) throw new Error(`Account "${oldName}" not found`);
    if (data.accounts.some((a) => a.name === newName)) {
      throw new Error(`Account name "${newName}" already exists`);
    }
    const updated = AccountRecordSchema.parse({ ...data.accounts[idx]!, name: newName });
    data.accounts[idx] = updated;
    const prov = normalizeProvider(updated.provider);
    if (data.active[prov] === oldName) {
      data.active[prov] = newName;
    }
    saveFileUnlocked(data);
    return updated;
  });
}
