import { listAccounts, normalizeProvider } from '../store/accounts.js';

export const HARNESS_ABBREVIATIONS = {
  claude: 'cl',
  codex: 'cx',
  agy: 'ag',
  grok: 'gr',
  devin: 'dv',
  pi: 'p',
} as const;

export const shortcuts = Object.values(HARNESS_ABBREVIATIONS);

export function providerArg(value: string): string;
export function providerArg(value?: string): string | undefined;
export function providerArg(value?: string): string | undefined {
  if (!value) return undefined;
  const name = normalizeProvider(value);
  const match = Object.entries(HARNESS_ABBREVIATIONS).find(([, alias]) => alias === name);
  return match && !listAccounts(name).length ? match[0] : name;
}
