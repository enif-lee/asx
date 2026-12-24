// Brand accents are separate from quota pace colors.
const PROVIDER_COLOR: Record<string, string> = {
  claude: '#D97757',
  codex: '#10A37F',
  grok: '#38BDF8',
  cursor: '#A78BFA',
  devin: '#3B82F6',
  zai: '#EAB308',
  pi: '#EC4899',
  agy: '#6366F1',
  gemini: '#6366F1',
};

export function providerAccent(provider: string): string | undefined {
  return Object.hasOwn(PROVIDER_COLOR, provider) ? PROVIDER_COLOR[provider] : undefined;
}
