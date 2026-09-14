/** Browser copy of gateway model-group search (no Node imports). */

export interface SearchableGroup {
  label: string;
  modelId: string;
  family?: string;
  accounts?: Array<{
    chipLabel?: string;
    accountName?: string;
    provider?: string;
    virtualId?: string;
  }>;
}

export function compactSearchText(s: string): string {
  return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function modelGroupSearchHaystack(g: SearchableGroup): string {
  return [
    g.label,
    g.modelId,
    g.family,
    ...(g.accounts || []).flatMap((a) => [a.chipLabel, a.accountName, a.provider, a.virtualId]),
  ].filter(Boolean).join(' ');
}

export function modelGroupMatchesQuery(g: SearchableGroup, query: string): boolean {
  const raw = (query || '').trim().toLowerCase();
  if (!raw) return true;
  const hay = modelGroupSearchHaystack(g).toLowerCase();
  const compactHay = compactSearchText(hay);
  return raw.split(/\s+/).every((tok) => {
    if (hay.includes(tok)) return true;
    const compact = compactSearchText(tok);
    return compact.length > 0 && compactHay.includes(compact);
  });
}

export function filterModelGroups<T extends SearchableGroup>(groups: T[], query: string): T[] {
  if (!(query || '').trim()) return groups;
  return groups.filter((g) => modelGroupMatchesQuery(g, query));
}
