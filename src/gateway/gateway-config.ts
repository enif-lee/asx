// Gateway-wide settings: inbound API keys, routing strategy, retry, streaming
// keepalive, model aliases/exclusions and payload rules. One JSON file in the
// asx config dir (bind-mounted into the vault, so host CLIs read the same file).
// Every field defaults to the pre-existing behavior; a missing file changes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { getAsxConfigDir } from '../utils/platform.js';
import { dlog } from '../utils/log.js';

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

export const gatewayConfigSchema = z.object({
  apiKeys: z.array(z.string().min(1)).default([]),
  routing: z.object({
    strategy: z.enum(['priority', 'fill-first', 'round-robin', 'weighted']).default('priority'),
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

/** First inbound key, for host-side clients (CLI, menubar, harness injection). */
export function gatewayClientKey(): string | undefined {
  if (process.env.ASX_GATEWAY_KEY) return process.env.ASX_GATEWAY_KEY;
  return getGatewayConfig().apiKeys[0];
}

export function resetGatewayConfigCache(): void {
  cachedFile = '';
  cachedMtime = -1;
  checkedAt = 0;
  cached = DEFAULT_GATEWAY_CONFIG;
}
