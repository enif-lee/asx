import { PROVIDER_ICON } from './provider-icons';

// Brand accent per provider — aligned with the menubar palette.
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

export function providerColor(provider: string): string {
  return PROVIDER_COLOR[provider] || 'var(--muted-foreground)';
}

export function ProviderIcon({ provider, size = 14 }: { provider: string; size?: number }) {
  const icon = PROVIDER_ICON[provider];
  const color = providerColor(provider);
  if (!icon) {
    return (
      <span
        aria-hidden
        className="flex items-center justify-center rounded-[4px] font-semibold text-white"
        style={{ width: size, height: size, fontSize: size * 0.62, background: color }}
      >
        {provider.slice(0, 1).toUpperCase()}
      </span>
    );
  }
  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox={icon.viewBox}
      fill="currentColor"
      style={{ color, flex: 'none' }}
    >
      {icon.paths.map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  );
}
