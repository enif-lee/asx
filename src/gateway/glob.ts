// `*`-only, case-insensitive model name globs (CLIProxyAPI matchModelPattern).
const cache = new Map<string, RegExp>();

export function globMatch(pattern: string, value: string): boolean {
  let re = cache.get(pattern);
  if (!re) {
    const src = pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    re = new RegExp(`^${src}$`, 'i');
    cache.set(pattern, re);
  }
  return re.test(value);
}

export function anyGlobMatch(patterns: readonly string[] | undefined, value: string): boolean {
  return !!patterns?.some((p) => globMatch(p, value));
}
