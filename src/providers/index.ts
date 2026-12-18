import { normalizeProvider, type AccountRecord } from '../store/accounts.js';
import { agyProvider } from './agy.js';
import { claudeProvider } from './claude.js';
import { codexProvider } from './codex.js';
import { zaiProvider } from './env-provider.js';
import { devinProvider, grokProvider, piProvider } from './other-native.js';
import type { ProviderAdapter } from './types.js';

const REGISTRY: Record<string, ProviderAdapter> = {
  claude: claudeProvider,
  codex: codexProvider,
  agy: agyProvider,
  grok: grokProvider,
  devin: devinProvider,
  pi: piProvider,
  zai: zaiProvider,
};

export function getProviderAdapter(provider: string): ProviderAdapter | undefined {
  return REGISTRY[normalizeProvider(provider)];
}

export function getAdapterForAccount(account: AccountRecord): ProviderAdapter {
  const exact = getProviderAdapter(account.provider);
  if (exact) return exact;
  if (account.kind === 'env_key') return zaiProvider;
  throw new Error(`Unsupported provider "${account.provider}"`);
}

export function listProviderIds(): string[] {
  return Object.keys(REGISTRY);
}
