// Admin page API client (/api/admin/*, admin key). Unlike the menubar
// dashboard it asks for the key in a form, not window.prompt.
const KEY_STORAGE = 'asx-gateway-key';

export function storedAdminKey(): string | null {
  try { return localStorage.getItem(KEY_STORAGE); } catch { return null; }
}

export function storeAdminKey(key: string | null): void {
  try {
    if (key) localStorage.setItem(KEY_STORAGE, key);
    else localStorage.removeItem(KEY_STORAGE);
  } catch {}
}

export class AuthError extends Error {}

export async function adminFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const key = storedAdminKey();
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (init.body) headers['Content-Type'] = 'application/json';
  const r = await fetch(path, { ...init, headers });
  const body = await r.json().catch(() => ({}));
  if (r.status === 401 || r.status === 403) throw new AuthError(body?.error?.message || body?.error || `HTTP ${r.status}`);
  if (!r.ok) throw new Error(body?.error || `HTTP ${r.status}`);
  return body as T;
}

export type KeyScope = 'admin' | 'manager';

export interface KeyView {
  id: string;
  name: string;
  scope: KeyScope;
  prefix: string;
  createdAt?: string;
  legacy: boolean;
}

export interface Grouped {
  key: string;
  requests: number;
  input: number;
  output: number;
  cached: number;
  reasoning: number;
  errors?: number;
  avgMs?: number | null;
  lastTs?: number;
}

export interface Overview {
  days: number;
  you: { scope: 'admin' | 'manager' | 'session'; keyId: string };
  totals: { requests: number; input: number; output: number; cached: number; reasoning: number };
  errors: number;
  dailyByKey: Array<{ day: string; keyId: string; requests: number; tokens: number; errors: number }>;
  byKey: Grouped[];
  byEndpoint: Grouped[];
  byModel: Grouped[];
  byAccount: Grouped[];
  bySource: Grouped[];
  keys: KeyView[];
}

export interface RequestRow {
  transport?: string | null;
  adjustments?: string[] | null;
  id: number;
  ts: number;
  account: string;
  provider: string;
  model: string;
  source: string;
  stream: boolean;
  status: string;
  httpStatus: number | null;
  input: number;
  output: number;
  durationMs: number | null;
  error: string | null;
  keyId?: string;
  endpoint?: string;
  sessionId?: string;
}

export interface SessionRow {
  id: string;
  keyId: string;
  harness: string;
  profile: string;
  host: string;
  cwd: string;
  createdAt: number;
  lastUsedAt: number;
  endedAt: number | null;
  endReason: string | null;
  state: 'active' | 'idle' | 'exited' | 'revoked' | string;
  requests: number;
  input: number;
  output: number;
  errors: number;
  lastRequestTs: number | null;
  accounts: string[];
  models: string[];
}

export const fetchSessions = (days: number) =>
  adminFetch<{ sessions: SessionRow[]; idleExpiryMs: number }>(`/api/admin/sessions?days=${days}`);

export const revokeSession = (id: string) =>
  adminFetch<{ ok: boolean }>(`/api/admin/sessions/${encodeURIComponent(id)}/revoke`, { method: 'POST' });

export const fetchOverview = (days: number) => adminFetch<Overview>(`/api/admin/overview?days=${days}`);

export const fetchRequests = (f: { keyId?: string; endpoint?: string; status?: string; sessionId?: string; limit?: number }) => {
  const q = new URLSearchParams({ limit: String(f.limit ?? 200) });
  if (f.keyId !== undefined) q.set('keyId', f.keyId);
  if (f.sessionId !== undefined) q.set('sessionId', f.sessionId);
  if (f.endpoint) q.set('endpoint', f.endpoint);
  if (f.status) q.set('status', f.status);
  return adminFetch<{ requests: RequestRow[] }>(`/api/admin/requests?${q}`);
};

export const createKey = (name: string, scope: KeyScope) =>
  adminFetch<{ key: KeyView & { key: string } }>('/api/admin/keys', { method: 'POST', body: JSON.stringify({ name, scope }) });

export const updateKey = (id: string, patch: { name?: string; scope?: KeyScope }) =>
  adminFetch<{ keys: KeyView[] }>(`/api/admin/keys/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });

export const deleteKey = (id: string) =>
  adminFetch<{ keys: KeyView[] }>(`/api/admin/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });

/** Display name for a request-log key id. */
export function keyLabel(id: string, keys: KeyView[]): string {
  if (!id) return 'No key / not tracked';
  return keys.find((k) => k.id === id)?.name ?? `revoked ${id}`;
}
