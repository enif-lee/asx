// Vault-only credential resolution for backend providers.
//
// The Docker vault container is the single source of truth for credentials.
// Nothing here touches the host secure store, the macOS Keychain, host config
// files (~/.codex/auth.json, ...), or host environment variables — accounts
// without a vault user simply have no credential.
import { getAccountByName } from '../storage/account-store.js';
import { readVaultCredential } from '../docker/credentials.js';

/** Linux user in the vault container that owns `accountName`, or null. */
export async function vaultAccountUser(accountName?: string): Promise<string | null> {
  if (!accountName) return null;
  try {
    const acct = getAccountByName(accountName);
    if (acct?.profileType === 'vault' && acct.vaultUser) return acct.vaultUser;
  } catch {
    // Unknown or ambiguous account name — no credential.
  }
  return null;
}

export interface VaultCredential {
  raw: string | null;
  vaultUser: string | null;
}

/** Read an account's credential from the vault container only. */
export async function readVaultAccountCredential(
  provider: string,
  accountName?: string,
): Promise<VaultCredential> {
  const vaultUser = await vaultAccountUser(accountName);
  if (!vaultUser) return { raw: null, vaultUser: null };
  try {
    const raw = await readVaultCredential(vaultUser, provider);
    return { raw, vaultUser };
  } catch {
    return { raw: null, vaultUser };
  }
}
