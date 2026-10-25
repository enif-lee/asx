// Server-owned account registration. The gateway is the only writer of the
// account registry (accounts.json) and of vault credentials, so a remote client
// registers accounts through /api/accounts* and /api/login instead of writing
// local files or running docker exec itself.
import { addAccount, getAccountByName, removeAccount, renameAccount, setProfileType } from '../storage/account-store.js';
import { readVaultCredential, writeVaultCredential } from '../docker/credentials.js';
import { ensureVaultUser, vaultUsernameForAccount } from '../docker/users.js';
import { getAdapter } from '../providers/index.js';
import { resolveVaultLoginPlan } from '../docker/vault-login.js';
import { getGatewayConfig, saveGatewaySettings } from './gateway-config.js';
import { dlog } from '../utils/log.js';

const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface LoginTarget {
  provider: string;
  name: string;
  vaultUser: string;
}

/** Stored provider id, default account name (`personal.<provider>`) and vault user. */
export function resolveLoginTarget(provider: string, name?: string, vaultUser?: string): LoginTarget {
  const adapter = getAdapter(provider);
  const stored = adapter.name || provider;
  const short = stored === 'claude-code' ? 'claude' : stored;
  const target = name || `personal.${short}`;
  if (!NAME_RE.test(target)) throw new Error(`invalid account name: ${target}`);
  return { provider: stored, name: target, vaultUser: vaultUsernameForAccount(vaultUser || target) };
}

/** After a login or credential write: confirm the vault holds a credential, then register the account. */
export async function finishVaultRegistration(t: LoginTarget): Promise<{ ok: true } | { ok: false; error: string }> {
  const cred = await readVaultCredential(t.vaultUser, t.provider);
  if (!cred) return { ok: false, error: `no ${t.provider} credential found for vault user ${t.vaultUser}` };
  if (t.provider === 'devin') {
    try {
      const { snapshotDevinModelCache } = await import('../providers/devin.js');
      await snapshotDevinModelCache(t.vaultUser);
    } catch {}
  }
  addAccount({ provider: t.provider, name: t.name, label: `vault:${t.vaultUser}`, profileType: 'vault', vaultUser: t.vaultUser });
  setProfileType(t.provider, t.name, 'vault', t.vaultUser);
  return { ok: true };
}

export type CredentialKind = 'api-key' | 'claude-long-lived';

/** Store a pasted secret (API key or Claude long-lived token) and register the account. */
export async function storeAccountCredential(t: LoginTarget, kind: CredentialKind, secret: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const value = secret.trim();
  if (!value) return { ok: false, error: 'empty credential' };
  await ensureVaultUser(t.vaultUser);
  if (kind === 'claude-long-lived') {
    if (t.provider !== 'claude' && t.provider !== 'claude-code') return { ok: false, error: 'long-lived tokens are Claude only' };
    const { makeLongLivedTokenCredential } = await import('../providers/claude-code.js');
    await writeVaultCredential(t.vaultUser, t.provider, makeLongLivedTokenCredential(value));
  } else {
    // Only API-token providers take a pasted key; OAuth adapters would prompt on the gateway's stdin.
    if (resolveVaultLoginPlan(t.provider).kind !== 'api-token') return { ok: false, error: `${t.provider} does not log in with an API key` };
    const adapter = getAdapter(t.provider);
    if (typeof adapter.login !== 'function') return { ok: false, error: `no API-key login for provider ${t.provider}` };
    await adapter.login(t.name, undefined, t.vaultUser, value);
  }
  return finishVaultRegistration(t);
}

export function renameAccountByName(from: string, to: string): void {
  if (!NAME_RE.test(to)) throw new Error(`invalid account name: ${to}`);
  if (!getAccountByName(from)) throw new Error(`account ${from} not found`);
  renameAccount(from, to);
  // Keep the renamed account's place in the display order. The rename already
  // happened, so a gateway.json that can't be written must not fail it.
  const order = getGatewayConfig().dashboard.accountOrder;
  try {
    if (order?.includes(from)) saveGatewaySettings({ dashboard: { accountOrder: order.map((n) => (n === from ? to : n)) } });
  } catch (err: any) {
    dlog(`[asx-gateway] rename ${from} → ${to}: account order not updated: ${err?.message || err}`);
  }
}

export function removeAccountByName(name: string): boolean {
  const acct = getAccountByName(name);
  return acct ? removeAccount(acct.provider, name) : false;
}
