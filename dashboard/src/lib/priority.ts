import { setModelEnabled } from '../../../src/gateway/model-catalog.js';
import type { RouteFamily, RoutePriorityPolicy } from '../../../src/gateway/route-priority.js';

export { setModelEnabled };

export function toggleModelBackend(
  policy: RoutePriorityPolicy,
  modelId: string,
  provider: string,
  family?: string,
): RoutePriorityPolicy {
  const id = modelId.toLowerCase();
  const prov = provider.toLowerCase();
  const current = policy.models[id] || (family ? policy.families[family as RouteFamily] : undefined);
  const backends = (current?.backends || []).map((b) => ({ ...b }));
  const hit = backends.find((b) => b.id === prov);
  if (hit) hit.enabled = !hit.enabled;
  else backends.push({ id: prov, enabled: false });
  return {
    ...policy,
    enabled: true,
    models: {
      ...policy.models,
      [id]: { enabled: true, backends },
    },
  };
}

export function insertBackendAt<T extends { id: string }>(list: T[], id: string, index: number): T[] {
  const item = list.find((b) => b.id === id);
  if (!item) return list;
  const others = list.filter((b) => b.id !== id);
  const i = Math.max(0, Math.min(index, others.length));
  return [...others.slice(0, i), item, ...others.slice(i)];
}

export function moveBackendById<T extends { id: string }>(list: T[], id: string, overId: string): T[] {
  if (id === overId) return list;
  const from = list.findIndex((b) => b.id === id);
  const to = list.findIndex((b) => b.id === overId);
  if (from < 0 || to < 0) return list;
  const next = list.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

export function reorderFamilyBackends(
  policy: RoutePriorityPolicy,
  family: string,
  from: number,
  to: number,
): RoutePriorityPolicy {
  const fam = policy.families[family as RouteFamily];
  if (!fam) return policy;
  const n = fam.backends.length;
  if (from === to || from < 0 || to < 0 || from >= n || to >= n) return policy;
  const backends = fam.backends.map((b) => ({ ...b }));
  const [item] = backends.splice(from, 1);
  backends.splice(to, 0, item);
  return {
    ...policy,
    families: { ...policy.families, [family]: { ...fam, backends } },
  };
}
