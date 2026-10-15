// Account list display order (gateway.json dashboard.accountOrder). Shared by
// the gateway (/api/usage, /api/accounts) and the dashboard's drag reorder.

/** Names in `order` first, in that order; the rest alphabetically after them. */
export function sortByAccountOrder<T extends { accountName: string }>(list: T[], order: string[] = []): T[] {
  const rank = (name: string) => {
    const i = order.indexOf(name);
    return i < 0 ? order.length : i;
  };
  return [...list].sort((a, b) => rank(a.accountName) - rank(b.accountName) || a.accountName.localeCompare(b.accountName));
}
