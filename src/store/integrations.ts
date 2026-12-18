import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { atomicWriteJson } from './fsutil.js';
import { withDirLockSync } from './lock.js';
import { getIntegrationsPath, getLocksDir } from './paths.js';

const ALLOWED_GOOGLE_OAUTH_HOSTS = new Set([
  'accounts.google.com',
  'oauth2.googleapis.com',
  'www.googleapis.com',
]);

const GoogleOAuthUrlSchema = z
  .string()
  .url()
  .refine((u) => {
    try {
      const parsed = new URL(u);
      return parsed.protocol === 'https:' && ALLOWED_GOOGLE_OAUTH_HOSTS.has(parsed.hostname);
    } catch {
      return false;
    }
  }, 'URL must use https:// on a Google OAuth host');

export const GoogleOAuthClientSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  projectId: z.string().optional(),
  authUri: GoogleOAuthUrlSchema.default('https://accounts.google.com/o/oauth2/auth'),
  tokenUri: GoogleOAuthUrlSchema.default('https://oauth2.googleapis.com/token'),
});
export type GoogleOAuthClient = z.infer<typeof GoogleOAuthClientSchema>;

export const GoogleConnectedAccountSchema = z.object({
  id: z.string().min(1),
  email: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().nonnegative(),
  scope: z.string().default(''),
  connectedAt: z.number().int().nonnegative(),
});
export type GoogleConnectedAccount = z.infer<typeof GoogleConnectedAccountSchema>;

export const IntegrationsFileSchema = z.object({
  version: z.number().default(1),
  google: z
    .object({
      client: GoogleOAuthClientSchema.nullable().default(null),
      accounts: z.array(GoogleConnectedAccountSchema).default([]),
    })
    .default({ client: null, accounts: [] }),
  slack: z
    .object({
      botToken: z.string().nullable().default(null),
      teamName: z.string().nullable().default(null),
      botName: z.string().nullable().default(null),
    })
    .default({ botToken: null, teamName: null, botName: null }),
});
export type IntegrationsFile = z.infer<typeof IntegrationsFileSchema>;

export interface SanitizedIntegrations {
  google: {
    hasClient: boolean;
    clientId: string | null;
    projectId: string | null;
    accounts: Array<{
      id: string;
      email: string;
      scope: string;
      connectedAt: number;
      hasRefreshToken: boolean;
    }>;
  };
  slack: {
    hasBotToken: boolean;
    tokenHint: string | null;
    teamName: string | null;
    botName: string | null;
  };
}

function lockDir(): string {
  return path.join(getLocksDir(), 'integrations.lock');
}

function loadUnlocked(): IntegrationsFile {
  const filePath = getIntegrationsPath();
  if (!fs.existsSync(filePath)) return IntegrationsFileSchema.parse({});
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err: any) {
    throw new Error(`Failed to parse ${filePath}: ${err?.message ?? err}. Refusing to overwrite.`);
  }
  const parsed = IntegrationsFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid schema in ${filePath}: ${parsed.error.message}. Refusing to overwrite.`);
  }
  return parsed.data;
}

function saveUnlocked(data: IntegrationsFile): void {
  atomicWriteJson(getIntegrationsPath(), data, 0o600);
}

export function loadIntegrations(): IntegrationsFile {
  return loadUnlocked();
}

export function maskSecretHint(token: string | null | undefined): string | null {
  if (!token) return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  const prefix = trimmed.startsWith('xoxb-') ? 'xoxb-' : trimmed.startsWith('xoxp-') ? 'xoxp-' : '';
  const tail = trimmed.length > prefix.length + 4 ? trimmed.slice(-4) : '';
  return `${prefix}••••${tail}`;
}

export function sanitizeIntegrations(data: IntegrationsFile): SanitizedIntegrations {
  return {
    google: {
      hasClient: Boolean(data.google.client),
      clientId: data.google.client?.clientId ?? null,
      projectId: data.google.client?.projectId ?? null,
      accounts: data.google.accounts.map((a) => ({
        id: a.id,
        email: a.email,
        scope: a.scope,
        connectedAt: a.connectedAt,
        hasRefreshToken: Boolean(a.refreshToken),
      })),
    },
    slack: {
      hasBotToken: Boolean(data.slack.botToken),
      tokenHint: maskSecretHint(data.slack.botToken),
      teamName: data.slack.teamName,
      botName: data.slack.botName,
    },
  };
}

export function getSanitizedIntegrations(): SanitizedIntegrations {
  return sanitizeIntegrations(loadUnlocked());
}

/**
 * Parse Google Cloud Console OAuth client JSON (`installed` or `web` wrapper)
 * or already-normalized client credentials object.
 */
export function parseGoogleClientSecretJson(input: unknown): GoogleOAuthClient {
  const obj = typeof input === 'string' ? JSON.parse(input) : input;
  if (!obj || typeof obj !== 'object') {
    throw new Error('Google OAuth client JSON must be an object');
  }
  const rec = obj as Record<string, any>;
  const raw = rec.installed ?? rec.web ?? rec;
  if (!raw || typeof raw !== 'object') {
    throw new Error('Missing installed/web credentials block in Google OAuth JSON');
  }
  const clientId = raw.client_id ?? raw.clientId;
  const clientSecret = raw.client_secret ?? raw.clientSecret;
  const projectId = raw.project_id ?? raw.projectId;
  const authUri = raw.auth_uri ?? raw.authUri ?? 'https://accounts.google.com/o/oauth2/auth';
  const tokenUri = raw.token_uri ?? raw.tokenUri ?? 'https://oauth2.googleapis.com/token';

  return GoogleOAuthClientSchema.parse({
    clientId,
    clientSecret,
    ...(typeof projectId === 'string' && projectId.trim() ? { projectId: projectId.trim() } : {}),
    authUri,
    tokenUri,
  });
}

export function setGoogleOAuthClient(input: unknown): SanitizedIntegrations {
  const client = parseGoogleClientSecretJson(input);
  return withDirLockSync(lockDir(), () => {
    const data = loadUnlocked();
    data.google.client = client;
    saveUnlocked(data);
    return sanitizeIntegrations(data);
  });
}

export function clearGoogleOAuthClient(): SanitizedIntegrations {
  return withDirLockSync(lockDir(), () => {
    const data = loadUnlocked();
    data.google.client = null;
    saveUnlocked(data);
    return sanitizeIntegrations(data);
  });
}

export function upsertGoogleAccount(account: GoogleConnectedAccount): SanitizedIntegrations {
  const parsed = GoogleConnectedAccountSchema.parse(account);
  return withDirLockSync(lockDir(), () => {
    const data = loadUnlocked();
    data.google.accounts = data.google.accounts.filter((a) => a.id !== parsed.id);
    data.google.accounts.push(parsed);
    saveUnlocked(data);
    return sanitizeIntegrations(data);
  });
}

export function updateGoogleAccountTokens(
  accountId: string,
  tokens: { accessToken: string; expiresAt: number; refreshToken?: string; scope?: string },
): GoogleConnectedAccount {
  return withDirLockSync(lockDir(), () => {
    const data = loadUnlocked();
    const idx = data.google.accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) throw new Error(`Google account "${accountId}" not connected`);
    const existing = data.google.accounts[idx]!;
    const updated = GoogleConnectedAccountSchema.parse({
      ...existing,
      accessToken: tokens.accessToken,
      expiresAt: tokens.expiresAt,
      refreshToken: tokens.refreshToken || existing.refreshToken,
      scope: tokens.scope || existing.scope,
    });
    data.google.accounts[idx] = updated;
    saveUnlocked(data);
    return updated;
  });
}

export function removeGoogleAccount(accountId: string): SanitizedIntegrations {
  return withDirLockSync(lockDir(), () => {
    const data = loadUnlocked();
    data.google.accounts = data.google.accounts.filter((a) => a.id !== accountId);
    saveUnlocked(data);
    return sanitizeIntegrations(data);
  });
}

export function setSlackBotToken(
  botToken: string | null,
  meta?: { teamName?: string | null; botName?: string | null },
): SanitizedIntegrations {
  return withDirLockSync(lockDir(), () => {
    const data = loadUnlocked();
    const trimmed = botToken?.trim() || null;
    const changed = data.slack.botToken !== trimmed;
    data.slack.botToken = trimmed;
    if (!trimmed) {
      data.slack.teamName = null;
      data.slack.botName = null;
    } else if (meta) {
      if (meta.teamName !== undefined) data.slack.teamName = meta.teamName;
      if (meta.botName !== undefined) data.slack.botName = meta.botName;
    } else if (changed) {
      data.slack.teamName = null;
      data.slack.botName = null;
    }
    saveUnlocked(data);
    return sanitizeIntegrations(data);
  });
}

export function updateSlackMeta(meta: { teamName: string | null; botName: string | null }): SanitizedIntegrations {
  return withDirLockSync(lockDir(), () => {
    const data = loadUnlocked();
    data.slack.teamName = meta.teamName;
    data.slack.botName = meta.botName;
    saveUnlocked(data);
    return sanitizeIntegrations(data);
  });
}
