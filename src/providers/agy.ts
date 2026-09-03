import fs from 'node:fs';
import readline from 'node:readline';
import { execSync } from 'node:child_process';
import type { ProviderAdapter } from './base.js';
import { setSecret, getSecret } from '../storage/secure-store.js';
import { addAccount, setActive, getActive } from '../storage/account-store.js';
import { getAgyAuthPath, getAgyAccountsPath, ensureDirFor } from '../utils/platform.js';
import { decodeJwtClaims } from '../utils/jwt.js';

const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

function getEnvApiKey(): string | undefined {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
}

function parseJson(raw: string): any | undefined {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function readKeychainAuth(): string | null {
  if (process.platform !== 'darwin' || process.env.VITEST) return null;
  try {
    const stdout = execSync('security find-generic-password -s "gemini" -a "antigravity" -w', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (stdout.startsWith('go-keyring-base64:')) {
      const b64 = stdout.slice('go-keyring-base64:'.length);
      return Buffer.from(b64, 'base64').toString('utf8');
    }
  } catch {}
  return null;
}

function readAuthFile(): string | null {
  const p = getAgyAuthPath();
  try {
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
  } catch {}
  return null;
}

function readAccountsFile(): any | undefined {
  const p = getAgyAccountsPath();
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {}
  return undefined;
}

function readCurrentRaw(): string | null {
  return readKeychainAuth() || readAuthFile() || getEnvApiKey() || null;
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

function extractAccessToken(raw: string): string | undefined {
  const data = parseJson(raw);
  if (!data || typeof data !== 'object') return undefined;
  return data.token?.access_token || data.access_token;
}

async function fetchGoogleUserEmail(accessToken: string): Promise<string | undefined> {
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.ok) {
      const data: any = await res.json();
      if (data?.email) return data.email;
    }
  } catch {}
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

  async loadCurrent(accountName: string, label?: string): Promise<void> {
    const raw = readCurrentRaw();
    if (!raw) {
      throw new Error('No active Antigravity (agy) credential found. Ensure agy is logged in or set GEMINI_API_KEY.');
    }

    let email = extractEmailFromCred(raw);
    if (!email) {
      const tok = extractAccessToken(raw);
      if (tok) {
        email = await fetchGoogleUserEmail(tok);
      }
    }
    if (!email) {
      const accts = readAccountsFile();
      email = accts?.active;
    }

    // Sync google_accounts.json if we resolved the real email
    if (email) {
      try {
        const acctsPath = getAgyAccountsPath();
        ensureDirFor(acctsPath);
        let existingAccts: any = { active: email, old: [] };
        if (fs.existsSync(acctsPath)) {
          try {
            existingAccts = JSON.parse(fs.readFileSync(acctsPath, 'utf8'));
            if (existingAccts.active && existingAccts.active !== email) {
              existingAccts.old = Array.from(new Set([...(existingAccts.old || []), existingAccts.active]));
            }
          } catch {}
        }
        existingAccts.active = email;
        fs.writeFileSync(acctsPath, JSON.stringify(existingAccts, null, 2), { mode: 0o600 });
      } catch {}
    }

    await setSecret('agy', accountName, raw);
    addAccount({
      provider: 'agy',
      name: accountName,
      label: label || email || accountName,
      email,
      profileType: 'system',
      addedAt: new Date().toISOString(),
    });
    setActive('agy', accountName);
  },

  async switchTo(accountName: string): Promise<void> {
    // Sync back any live refreshed token from current active account before switching away
    const active = getActive('agy');
    if (active && active !== accountName) {
      const live = readCurrentRaw();
      if (live) {
        try { await setSecret('agy', active, live); } catch {}
      }
    }

    const raw = await getSecret('agy', accountName);
    if (!raw) throw new Error(`No credential stored for agy/${accountName}`);

    const data = parseJson(raw);
    if (data && typeof data === 'object') {
      // If it's go-keyring format
      if (data.token && process.platform === 'darwin') {
        const b64 = 'go-keyring-base64:' + Buffer.from(raw).toString('base64');
        try {
          execSync(`security add-generic-password -U -s "gemini" -a "antigravity" -w "${b64}"`, {
            stdio: ['ignore', 'ignore', 'ignore'],
          });
        } catch {}
      }

      // If it's oauth_creds format, write to ~/.gemini/oauth_creds.json
      if (data.access_token || data.refresh_token) {
        const authPath = getAgyAuthPath();
        ensureDirFor(authPath);
        fs.writeFileSync(authPath, JSON.stringify(data, null, 2), { mode: 0o600 });
      }

      const email = extractEmailFromCred(raw);
      if (email) {
        const acctsPath = getAgyAccountsPath();
        ensureDirFor(acctsPath);
        let existingAccts: any = { active: email, old: [] };
        try {
          if (fs.existsSync(acctsPath)) {
            existingAccts = JSON.parse(fs.readFileSync(acctsPath, 'utf8'));
            if (existingAccts.active && existingAccts.active !== email) {
              existingAccts.old = Array.from(new Set([...(existingAccts.old || []), existingAccts.active]));
            }
            existingAccts.active = email;
          }
        } catch {}
        fs.writeFileSync(acctsPath, JSON.stringify(existingAccts, null, 2), { mode: 0o600 });
      }
    } else {
      process.env.GEMINI_API_KEY = raw;
    }

    setActive('agy', accountName);
  },

  async getCurrentEmail(): Promise<string | undefined> {
    const raw = readCurrentRaw();
    if (raw) {
      const email = extractEmailFromCred(raw);
      if (email) return email;
      const tok = extractAccessToken(raw);
      if (tok) {
        const liveEmail = await fetchGoogleUserEmail(tok);
        if (liveEmail) return liveEmail;
      }
    }
    const accts = readAccountsFile();
    return accts?.active;
  },

  async getCurrentCredential(): Promise<string | null> {
    return readCurrentRaw();
  },

  async login(accountName: string, label?: string): Promise<void> {
    console.log(`Log in to Antigravity (agy - API key) for account: ${accountName}`);
    console.log('Get a free API key at: https://aistudio.google.com/app/apikey');
    const key = await promptInput('Enter your GEMINI_API_KEY: ');
    if (!key) throw new Error('API key cannot be empty');

    const ok = await verifyApiKey(key);
    if (!ok) {
      throw new Error('Failed to verify API key against Google Gemini API.');
    }

    await setSecret('agy', accountName, key);
    addAccount({
      provider: 'agy',
      name: accountName,
      label: label || accountName,
      profileType: 'isolated',
      addedAt: new Date().toISOString(),
    });
    setActive('agy', accountName);
    console.log(`Saved agy/${accountName}`);
  },

  async getUsage(accountName?: string): Promise<string> {
    const raw = accountName ? await getSecret('agy', accountName) : await this.getCurrentCredential?.();
    if (!raw) return 'No credential';

    const data = parseJson(raw);
    if (data && typeof data === 'object') {
      const email = extractEmailFromCred(raw) || readAccountsFile()?.active || 'Google OAuth';
      const expiry = data.token?.expiry || data.expiry_date;
      const expStr = expiry ? new Date(expiry).toLocaleTimeString() : 'active';
      return `${email} (Google OAuth, exp: ${expStr})`;
    }

    // API Key
    const masked = raw.length > 8 ? `${raw.slice(0, 4)}...${raw.slice(-4)}` : 'key';
    return `API Key (${masked})`;
  },

  async isExpired(_accountName: string): Promise<boolean> {
    // agy natively refreshes its credentials via macOS Keychain and Jetski
    return false;
  },
};

// Backward-compatible alias
export const geminiAdapter = agyAdapter;
