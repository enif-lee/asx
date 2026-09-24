/** Codex's `chatgpt_base_url` aliases map onto the /v1 surface. */
export function normalizeInferencePath(p: string): string {
  const m = p.match(/^\/backend-api\/codex(\/.*)?$/);
  if (!m) return p;
  const rest = m[1] || '/';
  if (/^\/(responses|alpha\/search)/.test(rest)) return `/v1${rest}`;
  return p;
}

export interface PathRoute {
  path: string;
  /** Model forced by the base URL (`/asx-model/<id>/…`), overriding the body/path model. */
  model?: string;
  /** Account forced by the base URL (`/asx-profile/<name>/…`), like X-ASX-Profile. */
  profile?: string;
}

/**
 * Harnesses that can neither send X-ASX-Profile nor pick a gateway model (agy
 * 1.2.x ignores settings customModels) get their route baked into the base URL:
 * `http://127.0.0.1:8080/asx-model/<virtual id>/v1beta/…`. Prefixes may repeat
 * in any order; each segment is URI-encoded.
 */
export function splitRoutePrefix(p: string): PathRoute {
  const out: PathRoute = { path: p };
  for (;;) {
    const m = out.path.match(/^\/asx-(model|profile)\/([^/]+)(\/.*)?$/);
    if (!m) break;
    let value = m[2];
    try { value = decodeURIComponent(value); } catch {}
    if (m[1] === 'model') out.model = value;
    else out.profile = value;
    out.path = m[3] || '/';
  }
  out.path = normalizeInferencePath(out.path);
  return out;
}
