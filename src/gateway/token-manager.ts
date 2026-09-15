import { listAccounts, getAccountByName } from '../storage/account-store.js';
import { getSecret, setSecret } from '../storage/secure-store.js';
import { readVaultCredential, writeVaultCredential } from '../docker/credentials.js';
import { SingleFlight } from './single-flight.js';
import { getAdapter } from '../providers/index.js';
import { dlog } from '../utils/log.js';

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
      let rawCred: string | null = null;

      if (vaultUser) {
        try {
          rawCred = await readVaultCredential(vaultUser, provider);
        } catch (e: any) {
          dlog(`[token-manager] failed reading vault credential for ${vaultUser}: ${e?.message}`);
        }
      }

      if (!rawCred) {
        rawCred = await getSecret(provider, accountName);
      }

      if (!rawCred) {
        dlog(`[token-manager] no credential found for ${accountName}`);
        return null;
      }

      // 3. Check expiration and refresh if needed
      let token = rawCred;
      try {
        const adapter = getAdapter(provider);
        if (adapter.isExpired && (await adapter.isExpired(accountName))) {
          dlog(`[token-manager] ${accountName} is expired, executing single-flight refresh...`);
          if (adapter.refresh) {
            const res = await adapter.refresh(accountName);
            if (res.ok) {
              const updated = await getSecret(provider, accountName);
              if (updated) {
                token = updated;
                // Sync back to container vault user home
                if (vaultUser) await writeVaultCredential(vaultUser, provider, updated).catch(() => {});
              }
            }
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

    return result;
  }

  invalidate(accountName: string): void {
    this.cache.delete(`account:${accountName}`);
  }

  clear(): void {
    this.cache.clear();
  }
}

export const defaultTokenManager = new GatewayTokenManager();
