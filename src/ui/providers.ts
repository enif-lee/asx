import { accountHarness, listAccounts, normalizeProvider } from '../store/accounts.js';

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

/** Resolve only launch selectors. Unknown words still belong to the harness. */
export function launchMatches(harness: string, word: string): string[] {
  if (!word || word.startsWith('-')) return [];
  const accounts = listAccounts();
  const exact = accounts.find((a) => a.name === word);
  if (exact) return [exact.name];
  const alias = accounts.find((a) => a.alias === word);
  if (alias) {
    if (alias.disabled || accountHarness(alias) !== harness) {
      throw new Error(`Alias "${word}" is unavailable for ${harness}`);
    }
    return [alias.name];
  }
  const prefix = word.toLowerCase();
  return accounts.filter((a) =>
    !a.disabled && accountHarness(a) === harness && a.name.toLowerCase().startsWith(prefix))
    .map((a) => a.name);
}
