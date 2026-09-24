/** Codex's `chatgpt_base_url` aliases map onto the /v1 surface. */
export function normalizeInferencePath(p: string): string {
  const m = p.match(/^\/backend-api\/codex(\/.*)?$/);
  if (!m) return p;
  const rest = m[1] || '/';
  if (/^\/(responses|alpha\/search)/.test(rest)) return `/v1${rest}`;
  return p;
}
