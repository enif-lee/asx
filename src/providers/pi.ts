// Pi coding agent provider adapter (https://pi.dev).
// Pi stores multi-provider credentials in a single auth.json. The vault
// container is the single source of truth — host files are never read.
import { writeVaultCredential } from '../docker/credentials.js';
import { addAccount, setActive } from '../storage/account-store.js';
import type { ProviderAdapter } from './base.js';

export function summarizeAuth(raw: string | null): { label?: string; email?: string } {
  if (!raw) return {};
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    // auth.json is typically { "<provider>": { type, key/token, ... }, ... }
    const keys = Object.keys(data).filter((k) => k && typeof data[k] === 'object');
    if (!keys.length) return { label: 'empty' };
    // Prefer a known email field on any entry
    for (const k of keys) {
      const e = data[k];
      if (e && typeof e.email === 'string' && e.email) return { email: e.email, label: keys.join('+') };
    }
    return { label: keys.join('+') };
  } catch {
    return { label: 'auth.json' };
  }
}

export const piAdapter: ProviderAdapter = {
  name: 'pi',

  // Pi authenticates interactively via /login inside the TUI; there is no
  // non-interactive `pi login` subcommand. Log in via `asx vault shell`, then
  // re-run `asx login pi <name>` to capture the credential.
  getLoginCommand(): string[] | null {
    return null;
  },

  async login(accountName: string, label?: string, vaultUser?: string): Promise<void> {
    // Pi has no non-interactive CLI login. Prefer pasting auth.json via PI_AUTH_JSON,
    // or complete `/login` in `asx vault shell` and re-run `asx login pi <name>`.
    const fromEnv = process.env.PI_AUTH_JSON;
    if (!fromEnv) {
      throw new Error(
        'Pi has no non-interactive login. Run `asx vault shell`, complete `/login` in the pi TUI, then re-run `asx login pi <name>`. ' +
        'Or set PI_AUTH_JSON to a full auth.json string and retry `asx login pi <name>`.',
      );
    }
    if (!vaultUser) throw new Error('Pi login requires a vault user.');
    await writeVaultCredential(vaultUser, 'pi', fromEnv);
    const meta = summarizeAuth(fromEnv);
    addAccount({
      provider: 'pi',
      name: accountName,
      label: label || meta.label || accountName,
      email: meta.email,
    });
    setActive('pi', accountName);
  },
};
