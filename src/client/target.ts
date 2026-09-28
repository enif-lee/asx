// Which gateway this client talks to. Local (default): the Docker vault on this
// machine at 127.0.0.1. Remote: a URL set by `asx remote set` (client.json) or
// ASX_GATEWAY_URL; the client then never starts Docker or touches the vault,
// and account registration, usage and launch plans come from the gateway API.
import fs from 'node:fs';
import path from 'node:path';
import { ensureDirFor, getAsxConfigDir } from '../utils/platform.js';

export interface ClientConfig {
  url?: string;
  /** CLI key (admin for login and account changes). */
  key?: string;
  /** Key injected into harnesses (an inference key keeps admin out of agent tools). */
  harnessKey?: string;
}

export interface GatewayTarget {
  /** Base URL without a trailing slash. */
  url: string;
  /** Key from ASX_GATEWAY_KEY or client.json; local mode falls back to gateway.json. */
  key?: string;
  remote: boolean;
}

export function clientConfigPath(): string {
  return process.env.ASX_CLIENT_CONFIG || path.join(getAsxConfigDir(), 'client.json');
}

export function readClientConfig(): ClientConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(clientConfigPath(), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

export function writeClientConfig(cfg: ClientConfig): void {
  const file = clientConfigPath();
  ensureDirFor(file);
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
}

export function clearClientConfig(): void {
  try { fs.rmSync(clientConfigPath()); } catch {}
}

export function localGatewayPort(): number {
  return Number(process.env.ASX_GATEWAY_PORT) || 8080;
}

export function gatewayTarget(): GatewayTarget {
  const cfg = readClientConfig();
  const url = (process.env.ASX_GATEWAY_URL || cfg.url || '').trim().replace(/\/+$/, '');
  const key = process.env.ASX_GATEWAY_KEY || cfg.key || undefined;
  if (url) return { url, key, remote: true };
  return { url: `http://127.0.0.1:${localGatewayPort()}`, key, remote: false };
}

export function isRemoteGateway(): boolean {
  return gatewayTarget().remote;
}
