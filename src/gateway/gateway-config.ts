// Gateway-wide settings: inbound API keys, routing strategy, retry, streaming
// keepalive, model aliases/exclusions and payload rules. One JSON file in the
// asx config dir (bind-mounted into the vault, so host CLIs read the same file).
// Every field defaults to the pre-existing behavior; a missing file changes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { getAsxConfigDir, ensureDirFor } from '../utils/platform.js';
import { dlog } from '../utils/log.js';
import { gatewayTarget } from '../client/target.js';
import { derivedKeyId } from './inbound-auth.js';

const payloadModel = z.object({
  name: z.string(),
  protocol: z.string().optional(),
  fromProtocol: z.string().optional(),
}).passthrough();

const payloadSetRule = z.object({
  models: z.array(payloadModel).default([]),
  params: z.record(z.string(), z.unknown()).default({}),
});

const payloadFilterRule = z.object({
  models: z.array(payloadModel).default([]),
  params: z.array(z.string()).default([]),
});

const routingStrategy = z.enum(['priority', 'fill-first', 'round-robin', 'weighted']);

// A bare string key is admin (the pre-role behavior). `manager` keys may do
// everything but change API keys. Harnesses never get these keys: `asx
// <harness>` is issued a per-launch session token (session-tokens.ts).
const apiKeyEntry = z.union([
  z.string().min(1),
  z.object({
    key: z.string().min(1),
    // `inference` (a pre-release scope) reads as manager, so an old file never fails open.
    scope: z.preprocess((v) => (v === 'inference' ? 'manager' : v), z.enum(['admin', 'manager'])).default('admin'),
    // Set by the admin page; bare strings and older objects get a derived id.
    id: z.string().optional(),
    name: z.string().optional(),
    createdAt: z.string().optional(),
  }).passthrough(),
]);

export const gatewayConfigSchema = z.object({
  apiKeys: z.array(apiKeyEntry).default([]),
  // Where `asx start` publishes the vault's port. Off loopback = remote clients
  // can reach it, which requires apiKeys (fail-closed) and drops CORS `*`.
  server: z.object({
    publishHost: z.string().min(1).default('127.0.0.1'),
  }).passthrough().default({ publishHost: '127.0.0.1' }),
  routing: z.object({
    strategy: routingStrategy.default('priority'),
    unknownModelStatus: z.union([z.literal(404), z.literal(400)]).default(404),
    sessionAffinity: z.object({
      enabled: z.boolean().default(false),
      ttlSeconds: z.number().positive().default(3600),
    }).default({ enabled: false, ttlSeconds: 3600 }),
    weights: z.record(z.string(), z.number().nonnegative()).default({}),
  }).default({ strategy: 'priority', unknownModelStatus: 404, sessionAffinity: { enabled: false, ttlSeconds: 3600 }, weights: {} }),
  retry: z.object({
    requestRetry: z.number().int().nonnegative().default(0),
    maxRetryAccounts: z.number().int().nonnegative().default(0),
    maxRetryIntervalSeconds: z.number().nonnegative().default(30),
  }).default({ requestRetry: 0, maxRetryAccounts: 0, maxRetryIntervalSeconds: 30 }),
  cooldown: z.object({
    disabled: z.boolean().default(false),
    transientSeconds: z.number().nonnegative().default(30),
  }).default({ disabled: false, transientSeconds: 30 }),
  streaming: z.object({
    keepaliveSeconds: z.number().nonnegative().default(0),
    nonStreamKeepaliveSeconds: z.number().nonnegative().default(0),
    bootstrapRetries: z.number().int().nonnegative().default(0),
  }).default({ keepaliveSeconds: 0, nonStreamKeepaliveSeconds: 0, bootstrapRetries: 0 }),
  aliases: z.record(z.string(), z.union([z.string(), z.array(z.string())])).default({}),
  excludedModels: z.record(z.string(), z.array(z.string())).default({}),
  payload: z.object({
    default: z.array(payloadSetRule).default([]),
    override: z.array(payloadSetRule).default([]),
    filter: z.array(payloadFilterRule).default([]),
  }).passthrough().default({ default: [], override: [], filter: [] }),
  // Menubar icon bars. `accounts` unset = every account; set = only these names.
  menubar: z.object({
    accounts: z.array(z.string()).optional(),
  }).passthrough().default({}),
  // Account list display order (dashboard, menubar). Display only: routing
  // follows accounts.json. Names not listed follow, alphabetically.
  dashboard: z.object({
    accountOrder: z.array(z.string()).optional(),
  }).passthrough().default({}),
}).passthrough();

export type GatewayConfig = z.infer<typeof gatewayConfigSchema>;

export const DEFAULT_GATEWAY_CONFIG: GatewayConfig = gatewayConfigSchema.parse({});

export function gatewayConfigPath(): string {
  return process.env.ASX_GATEWAY_CONFIG || path.join(getAsxConfigDir(), 'gateway.json');
}

export function parseGatewayConfig(raw: unknown): GatewayConfig {
  return gatewayConfigSchema.parse(raw ?? {});
}

let override: GatewayConfig | null = null;
let cached: GatewayConfig = DEFAULT_GATEWAY_CONFIG;
let cachedFile = '';
let cachedMtime = -1;
let checkedAt = 0;

// Docker Desktop bind mounts don't reliably deliver fs.watch events, so the
// file's mtime is re-checked at most once a second on access instead.
const RECHECK_MS = 1000;

/** Current gateway settings (cached; re-read when the file's mtime changes). */
export function getGatewayConfig(): GatewayConfig {
  if (override) return override;
  const now = Date.now();
  const file = gatewayConfigPath();
  if (file === cachedFile && now - checkedAt < RECHECK_MS) return cached;
  checkedAt = now;
  let mtime = 0;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    cachedFile = file;
    cachedMtime = 0;
    cached = DEFAULT_GATEWAY_CONFIG;
    return cached;
  }
  if (file === cachedFile && mtime === cachedMtime) return cached;
  cachedFile = file;
  cachedMtime = mtime;
  try {
    const text = fs.readFileSync(file, 'utf8');
    cached = parseGatewayConfig(text.trim() ? JSON.parse(text) : {});
  } catch (e: any) {
    // Keep the last good config; a half-written or invalid file must not
    // drop inbound auth or routing settings.
    console.error(`[asx-gateway] ignoring invalid ${file}: ${e?.message || e}`);
    dlog(`[asx-gateway] gateway.json invalid: ${e?.message || e}`);
  }
  return cached;
}

/** Tests / embedders: pin a config (null restores file-backed loading). */
export function setGatewayConfigOverride(cfg: Partial<GatewayConfig> | null): void {
  override = cfg ? parseGatewayConfig(cfg) : null;
}

export type KeyScope = 'admin' | 'manager';
export interface InboundKey { key: string; scope: KeyScope; id?: string; name?: string; createdAt?: string }

export function inboundKeys(cfg: GatewayConfig = getGatewayConfig()): InboundKey[] {
  return cfg.apiKeys.map((k) => (typeof k === 'string'
    ? { key: k, scope: 'admin' as const }
    : { key: k.key, scope: k.scope, id: k.id, name: k.name, createdAt: k.createdAt }));
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\./.test(h);
}

/** The vault port is published beyond this machine. */
export function isExposed(cfg: GatewayConfig = getGatewayConfig()): boolean {
  return !isLoopbackHost(cfg.server.publishHost);
}

/** Exposed without any key: refuse to serve (and refuse to start). */
export function exposureError(cfg: GatewayConfig = getGatewayConfig()): string | undefined {
  if (!isExposed(cfg) || cfg.apiKeys.length) return undefined;
  return `gateway.json server.publishHost is ${cfg.server.publishHost} but apiKeys is empty — add a key before exposing the gateway`;
}

/** Key for host-side clients (CLI, menubar): env, client.json, then gateway.json (admin first). */
export function gatewayClientKey(): string | undefined {
  const target = gatewayTarget();
  if (target.key) return target.key;
  if (target.remote) return undefined;
  const keys = inboundKeys();
  return (keys.find((k) => k.scope === 'admin') || keys[0])?.key;
}

// Dashboard-editable subset: scalar settings only. apiKeys, aliases,
// excludedModels, payload and routing.weights stay file-only.
const settingsPatchSchema = z.object({
  routing: z.object({
    strategy: routingStrategy,
    unknownModelStatus: z.union([z.literal(404), z.literal(400)]),
    sessionAffinity: z.object({ enabled: z.boolean(), ttlSeconds: z.number().positive() }).partial().strict(),
  }).partial().strict(),
  retry: z.object({
    requestRetry: z.number().int().nonnegative(),
    maxRetryAccounts: z.number().int().nonnegative(),
    maxRetryIntervalSeconds: z.number().nonnegative(),
  }).partial().strict(),
  cooldown: z.object({ disabled: z.boolean(), transientSeconds: z.number().nonnegative() }).partial().strict(),
  streaming: z.object({
    keepaliveSeconds: z.number().nonnegative(),
    nonStreamKeepaliveSeconds: z.number().nonnegative(),
    bootstrapRetries: z.number().int().nonnegative(),
  }).partial().strict(),
  menubar: z.object({ accounts: z.array(z.string()).nullable() }).partial().strict(),
  dashboard: z.object({ accountOrder: z.array(z.string()).nullable() }).partial().strict(),
}).partial().strict();

export interface GatewaySettings {
  routing: Omit<GatewayConfig['routing'], 'weights'>;
  retry: GatewayConfig['retry'];
  cooldown: GatewayConfig['cooldown'];
  streaming: GatewayConfig['streaming'];
  menubar: { accounts: string[] | null };
  dashboard: { accountOrder: string[] | null };
}

export function gatewaySettings(cfg: GatewayConfig = getGatewayConfig()): GatewaySettings {
  const { weights: _weights, ...routing } = cfg.routing;
  return {
    routing,
    retry: cfg.retry,
    cooldown: cfg.cooldown,
    streaming: cfg.streaming,
    menubar: { accounts: cfg.menubar.accounts ?? null },
    dashboard: { accountOrder: cfg.dashboard.accountOrder ?? null },
  };
}

/**
 * Merge a dashboard settings patch into gateway.json. Keys outside the patch
 * (apiKeys, aliases, unknown fields) are kept as written. `menubar.accounts:
 * null` removes the list (every account shows); `dashboard.accountOrder: null`
 * removes the order (alphabetical). An unreadable file is left alone.
 */
export function saveGatewaySettings(patch: unknown, file = gatewayConfigPath()): GatewaySettings {
  const parsed = settingsPatchSchema.safeParse(patch ?? {});
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  const p = parsed.data;
  const { raw, mode } = readRawConfig(file);
  const section = (k: string) => (raw[k] && typeof raw[k] === 'object' ? raw[k] : {});
  const { sessionAffinity, ...routing } = p.routing ?? {};
  if (p.routing) {
    raw.routing = { ...section('routing'), ...routing };
    if (sessionAffinity) raw.routing.sessionAffinity = { ...(raw.routing.sessionAffinity || {}), ...sessionAffinity };
  }
  for (const k of ['retry', 'cooldown', 'streaming'] as const) {
    if (p[k]) raw[k] = { ...section(k), ...p[k] };
  }
  if (p.menubar && 'accounts' in p.menubar) {
    const { accounts: _old, ...rest } = section('menubar');
    raw.menubar = p.menubar.accounts == null ? rest : { ...rest, accounts: p.menubar.accounts };
  }
  if (p.dashboard && 'accountOrder' in p.dashboard) {
    const { accountOrder: _old, ...rest } = section('dashboard');
    raw.dashboard = p.dashboard.accountOrder == null ? rest : { ...rest, accountOrder: p.dashboard.accountOrder };
  }
  const cfg = parseGatewayConfig(raw);
  writeRawConfig(file, raw, mode);
  return gatewaySettings(cfg);
}

function readRawConfig(file: string): { raw: Record<string, any>; mode: number } {
  if (!fs.existsSync(file)) return { raw: {}, mode: 0o600 };
  const mode = fs.statSync(file).mode & 0o777;
  const text = fs.readFileSync(file, 'utf8');
  const raw = text.trim() ? JSON.parse(text) : {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file} is not a JSON object`);
  return { raw, mode };
}

function writeRawConfig(file: string, raw: Record<string, any>, mode: number): void {
  ensureDirFor(file);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
  resetGatewayConfigCache();
}

// --- API key management (admin page) ---------------------------------------

/** What the admin page may see of a key: never the key itself. */
export interface KeyView {
  id: string;
  name: string;
  scope: KeyScope;
  /** Last 4 characters (asx_ keys keep their prefix), to tell keys apart. */
  prefix: string;
  createdAt?: string;
  /** Written as a bare string (pre-scope format). */
  legacy: boolean;
}

/** Enough to tell keys apart without revealing a short hand-written key. */
function keyHint(key: string): string {
  if (key.length < 16) return '…';
  return `${key.startsWith('asx_') ? 'asx_' : ''}…${key.slice(-4)}`;
}

function keyEntryId(e: InboundKey): string {
  return e.id || derivedKeyId(e.key);
}

export function listKeyViews(cfg: GatewayConfig = getGatewayConfig()): KeyView[] {
  const entries = inboundKeys(cfg);
  return cfg.apiKeys.map((k, i) => {
    const e = entries[i];
    return {
      id: keyEntryId(e),
      name: e.name || (typeof k === 'string' ? 'legacy key' : `key ${i + 1}`),
      scope: e.scope,
      prefix: keyHint(e.key),
      createdAt: e.createdAt,
      legacy: typeof k === 'string',
    };
  });
}

/** Refuse a key set that would lock admins out or leave an exposed gateway keyless. */
function assertKeySetUsable(raw: Record<string, any>): void {
  const cfg = parseGatewayConfig(raw);
  const keys = inboundKeys(cfg);
  if (keys.length && !keys.some((k) => k.scope === 'admin')) {
    throw new Error('at least one admin key must remain');
  }
  if (!keys.length && isExposed(cfg)) {
    throw new Error('the gateway is exposed (server.publishHost): at least one key must remain');
  }
}

function mutateKeys(fn: (keys: any[]) => any[], file: string): void {
  const { raw, mode } = readRawConfig(file);
  if (raw.apiKeys !== undefined && !Array.isArray(raw.apiKeys)) throw new Error('gateway.json apiKeys is not an array; fix the file first');
  const next = { ...raw, apiKeys: fn([...(raw.apiKeys || [])]) };
  parseGatewayConfig(next);
  assertKeySetUsable(next);
  writeRawConfig(file, next, mode);
}

function findKeyIndex(keys: any[], id: string): number {
  return keys.findIndex((k) => {
    const key = typeof k === 'string' ? k : k?.key;
    return typeof key === 'string' && ((typeof k === 'object' && k.id === id) || derivedKeyId(key) === id);
  });
}

/** Create a key; the plaintext is returned only here. */
export function createApiKey(name: string, scope: KeyScope, file = gatewayConfigPath()): KeyView & { key: string } {
  const clean = name.trim().slice(0, 64) || 'unnamed';
  const key = `asx_${randomBytes(24).toString('base64url')}`;
  const id = `k_${randomBytes(5).toString('hex')}`;
  const createdAt = new Date().toISOString();
  mutateKeys((keys) => [...keys, { key, scope, id, name: clean, createdAt }], file);
  return { id, name: clean, scope, prefix: keyHint(key), createdAt, legacy: false, key };
}

export function updateApiKey(id: string, patch: { name?: string; scope?: KeyScope }, file = gatewayConfigPath()): void {
  mutateKeys((keys) => {
    const i = findKeyIndex(keys, id);
    if (i < 0) throw new Error(`key ${id} not found`);
    const k = keys[i];
    const entry = typeof k === 'string' ? { key: k, scope: 'admin', id } : { ...k, id: k.id || id };
    if (patch.name !== undefined) entry.name = patch.name.trim().slice(0, 64);
    if (patch.scope) entry.scope = patch.scope;
    keys[i] = entry;
    return keys;
  }, file);
}

export function deleteApiKey(id: string, file = gatewayConfigPath()): void {
  mutateKeys((keys) => {
    const i = findKeyIndex(keys, id);
    if (i < 0) throw new Error(`key ${id} not found`);
    keys.splice(i, 1);
    return keys;
  }, file);
}

export function resetGatewayConfigCache(): void {
  cachedFile = '';
  cachedMtime = -1;
  checkedAt = 0;
  cached = DEFAULT_GATEWAY_CONFIG;
}
