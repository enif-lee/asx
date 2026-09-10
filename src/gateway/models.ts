import { listAccounts, getActive } from '../storage/account-store.js';
import { backendChoices } from '../proxy/models.js';
import type { VirtualModelInfo } from './types.js';

export function getProviderChoices(provider: string): Array<{ id: string; name?: string }> {
  const norm = provider.toLowerCase();
  try {
    const choices = backendChoices(norm);
    if (choices && choices.length > 0) {
      return choices.map((c) => ({ id: c.id, name: (c as any).displayName || c.id }));
    }
  } catch {}

  // Fallback defaults if choices not available
  switch (norm) {
    case 'claude':
    case 'claude-code':
      return [
        { id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet' },
        { id: 'claude-3-5-sonnet', name: 'Claude 3.5 Sonnet' },
        { id: 'claude-3-5-haiku', name: 'Claude 3.5 Haiku' },
      ];
    case 'codex':
    case 'openai':
      return [
        { id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol' },
        { id: 'gpt-4o', name: 'GPT-4o' },
        { id: 'o3-mini', name: 'o3-mini' },
      ];
    case 'agy':
    case 'gemini':
      return [
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
        { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      ];
    case 'grok':
      return [
        { id: 'grok-2-latest', name: 'Grok 2' },
        { id: 'grok-beta', name: 'Grok Beta' },
      ];
    default:
      return [{ id: 'default', name: 'Default Model' }];
  }
}

/** Virtual model ids to inject into a harness picker. Prefer the named account, then personal.codex. */
export function virtualModelIdsForLaunch(accountName?: string): string[] {
  const all = buildVirtualModels();
  if (accountName) {
    const mine = all.filter((m) => m.accountName === accountName).map((m) => m.id);
    if (mine.length) return mine;
  }
  const preferred = all.filter((m) => m.accountName === 'personal.codex').map((m) => m.id);
  if (preferred.length) return preferred;
  return all.map((m) => m.id);
}

export function defaultHarnessProfile(): string {
  const accounts = listAccounts();
  return accounts.find((a) => a.name === 'personal.codex')?.name
    || accounts[0]?.name
    || '';
}

export function buildVirtualModels(): VirtualModelInfo[] {
  const accounts = listAccounts();
  const models: VirtualModelInfo[] = [];

  for (const acct of accounts) {
    const choices = getProviderChoices(acct.provider);
    for (const c of choices) {
      models.push({
        id: `${acct.name}--${c.id}`,
        accountName: acct.name,
        provider: acct.provider,
        realModel: c.id,
        displayName: `[${acct.name}] ${c.name || c.id}`,
      });
    }
  }

  return models;
}

export interface ParsedModelRoute {
  accountName?: string;
  realModel: string;
}

export function parseModelRoute(requestedModel: string, headerProfile?: string): ParsedModelRoute {
  if (!requestedModel) {
    return { accountName: headerProfile, realModel: 'default' };
  }

  // Check for composite syntax: account--model
  if (requestedModel.includes('--')) {
    const parts = requestedModel.split('--');
    const accountName = parts[0];
    const realModel = parts.slice(1).join('--');
    return { accountName, realModel };
  }

  // Check for account:model syntax
  if (requestedModel.includes(':') && !requestedModel.startsWith('http')) {
    const parts = requestedModel.split(':');
    const accountName = parts[0];
    const realModel = parts.slice(1).join(':');
    return { accountName, realModel };
  }

  // Fallback to header or default
  return {
    accountName: headerProfile,
    realModel: requestedModel,
  };
}
