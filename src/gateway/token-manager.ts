import { listAccounts, getAccountByName } from '../storage/account-store.js';
import { readVaultCredential } from '../docker/credentials.js';
import { SingleFlight } from './single-flight.js';
import { getAdapter } from '../providers/index.js';
import { dlog } from '../utils/log.js';
import { getGatewayConfig } from './gateway-config.js';
import { sortByAccountOrder } from './account-order.js';

export interface CachedCredential {
  accountName: string;
  provider: string;
  vaultUser: string;
  token: string;
  rawCredential?: any;
  cachedAt: number;
}

export class GatewayTokenManager {
  private cache = new Map<string, CachedCredential>();
  private singleFlight = new SingleFlight();

  async getCredential(accountName: string, forceRefresh = false): Promise<CachedCredential | null> {
    const acct = getAccountByName(accountName);
    if (!acct) {
      dlog(`[token-manager] account not found: ${accountName}`);
      return null;
    }

    const provider = acct.provider;
    const vaultUser = acct.profileType === 'vault' ? (acct.vaultUser || undefined) : undefined;
    const cacheKey = `account:${accountName}`;

    // Return cached if valid and not forcing refresh
    if (!forceRefresh) {
      const cached = this.cache.get(cacheKey);
      if (cached && Date.now() - cached.cachedAt < 60_000) { // 1 min memory TTL
        return cached;
      }
    }

    return this.singleFlight.do(cacheKey, async () => {
      // Vault-only: the container is the single source of truth. Accounts
      // without a vault user have no credential (no host fallback).
      let rawCred: string | null = null;

      if (vaultUser) {
        try {
          rawCred = await readVaultCredential(vaultUser, provider);
        } catch (e: any) {
          dlog(`[token-manager] failed reading vault credential for ${vaultUser}: ${e?.message}`);
        }
      }

      if (!rawCred) {
        dlog(`[token-manager] no credential found for ${accountName}`);
        return null;
      }

      // 3. Check expiration and refresh if needed. forceRefresh skips the expiry
      // gate — callers use it after an upstream 401 told us the access token is
      // bad even though the local expiry timestamp still looks valid.
      let token = rawCred;
      try {
        const adapter = getAdapter(provider);
        const expired = adapter.isExpired ? await adapter.isExpired(accountName) : false;
        if (adapter.refresh && (expired || forceRefresh)) {
          dlog(`[token-manager] ${accountName} ${expired ? 'is expired' : 'force-refresh requested'}, executing single-flight refresh...`);
          const res = await adapter.refresh(accountName);
          if (res.ok) {
            const updated = vaultUser
              ? await readVaultCredential(vaultUser, provider).catch(() => null)
              : null;
            if (updated) token = updated;
          }
        }
      } catch (e: any) {
        dlog(`[token-manager] refresh check error: ${e?.message}`);
      }

      const entry: CachedCredential = {
        accountName,
        provider,
        vaultUser: vaultUser || '',
        token,
        cachedAt: Date.now(),
      };

      this.cache.set(cacheKey, entry);
      return entry;
    });
  }

  async listAllAccounts(): Promise<Array<{ accountName: string; provider: string; vaultUser: string; hasToken: boolean; label?: string }>> {
    const accounts = listAccounts();
    const result = [];

    for (const a of accounts) {
      const vaultUser = a.profileType === 'vault' ? (a.vaultUser || '') : '';
      const hasToken = !!(await this.getCredential(a.name).catch(() => null));
      result.push({
        accountName: a.name,
        provider: a.provider,
        vaultUser,
        hasToken,
        label: a.label,
      });
    }

    // Dashboard + /api/accounts order: gateway.json dashboard.accountOrder, then alphabetical.
    return sortByAccountOrder(result, getGatewayConfig().dashboard.accountOrder);
  }

  invalidate(accountName: string): void {
    this.cache.delete(`account:${accountName}`);
  }

  clear(): void {
    this.cache.clear();
  }
}

export const defaultTokenManager = new GatewayTokenManager();
