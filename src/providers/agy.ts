import readline from 'node:readline';
import type { ProviderAdapter } from './base.js';
import { writeVaultCredential } from '../docker/credentials.js';
import { addAccount, setActive } from '../storage/account-store.js';
import { decodeJwtClaims } from '../utils/jwt.js';
import { readVaultAccountCredential } from './vault-credential.js';

const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

function parseJson(raw: string): any | undefined {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function extractEmailFromCred(raw: string): string | undefined {
  const data = parseJson(raw);
  if (!data || typeof data !== 'object') return undefined;
  if (data.id_token) {
    const claims = decodeJwtClaims(data.id_token);
    if (claims?.email) return claims.email;
  }
  if (data.token?.id_token) {
    const claims = decodeJwtClaims(data.token.id_token);
    if (claims?.email) return claims.email;
  }
  return undefined;
}

async function verifyApiKey(key: string): Promise<boolean> {
  try {
    const res = await fetch(`${GEMINI_MODELS_URL}?key=${encodeURIComponent(key)}`);
    return res.ok;
  } catch {
    return false;
  }
}

async function promptInput(prompt: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export const agyAdapter: ProviderAdapter = {
  name: 'agy',

  async login(accountName: string, label?: string, vaultUser?: string): Promise<void> {
    if (!vaultUser) throw new Error('agy login requires a vault user.');
    console.log(`Log in to Antigravity (agy - API key) for account: ${accountName}`);
    console.log('Get a free API key at: https://aistudio.google.com/app/apikey');
    const key = await promptInput('Enter your GEMINI_API_KEY: ');
    if (!key) throw new Error('API key cannot be empty');

    const ok = await verifyApiKey(key);
    if (!ok) {
      throw new Error('Failed to verify API key against Google Gemini API.');
    }

    // The key lives in the vault container only — never the host store.
    await writeVaultCredential(vaultUser, 'agy', key);
    addAccount({
      provider: 'agy',
      name: accountName,
      label: label || accountName,
      addedAt: new Date().toISOString(),
    });
    setActive('agy', accountName);
    console.log(`Saved agy/${accountName}`);
  },

  async getUsage(accountName?: string): Promise<string> {
    if (!accountName) return 'No credential';
    const { raw } = await readVaultAccountCredential('agy', accountName);
    if (!raw) return 'No credential';

    const data = parseJson(raw);
    if (data && typeof data === 'object') {
      const email = extractEmailFromCred(raw) || 'Google OAuth';
      const expiry = data.token?.expiry || data.expiry_date;
      const expStr = expiry ? new Date(expiry).toLocaleTimeString() : 'active';
      return `${email} (Google OAuth, exp: ${expStr})`;
    }

    // API Key
    const masked = raw.length > 8 ? `${raw.slice(0, 4)}...${raw.slice(-4)}` : 'key';
    return `API Key (${masked})`;
  },

  async isExpired(_accountName: string): Promise<boolean> {
    return false;
  },
};

// Backward-compatible alias
export const geminiAdapter = agyAdapter;
