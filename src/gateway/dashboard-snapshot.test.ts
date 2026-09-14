import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { insertBackendAt, moveBackendById } from '../../dashboard/src/lib/priority.ts';
import { readSnapshot } from '../../dashboard/src/lib/snapshot.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('dashboard snapshot', () => {
  it('hydrates last usage and model groups', () => {
    const snap = readSnapshot(JSON.stringify({
      rows: [{ accountName: 'personal.zai', provider: 'zai', requestCount: 3, windows: [], na: true }],
      groups: [{ modelId: 'glm-5', label: 'GLM 5', accounts: [] }],
      policy: { enabled: true, families: {}, models: {} },
      familyLabels: { glm: 'GLM' },
    }));
    expect(snap?.rows[0]?.accountName).toBe('personal.zai');
    expect(snap?.groups[0]?.modelId).toBe('glm-5');
    expect(snap?.familyLabels.glm).toBe('GLM');
  });

  it('rejects missing or broken payloads', () => {
    expect(readSnapshot(null)).toBeNull();
    expect(readSnapshot('{')).toBeNull();
    expect(readSnapshot('{"rows":[]}')).toBeNull();
    expect(readSnapshot('{"groups":[]}')).toBeNull();
  });

  it('insertBackendAt places the dragged backend among the others', () => {
    const list = [{ id: 'codex' }, { id: 'cursor' }, { id: 'devin' }, { id: 'agy' }];
    expect(insertBackendAt(list, 'cursor', 0).map((b) => b.id)).toEqual(['cursor', 'codex', 'devin', 'agy']);
    expect(insertBackendAt(list, 'cursor', 3).map((b) => b.id)).toEqual(['codex', 'devin', 'agy', 'cursor']);
    expect(insertBackendAt(list, 'codex', 2).map((b) => b.id)).toEqual(['cursor', 'devin', 'codex', 'agy']);
  });

  it('moveBackendById inserts the dragged backend at the hover target', () => {
    const list = [{ id: 'codex' }, { id: 'cursor' }, { id: 'devin' }, { id: 'agy' }];
    expect(moveBackendById(list, 'codex', 'devin').map((b) => b.id)).toEqual(['cursor', 'devin', 'codex', 'agy']);
    expect(moveBackendById(list, 'agy', 'codex').map((b) => b.id)).toEqual(['agy', 'codex', 'cursor', 'devin']);
    expect(moveBackendById(list, 'cursor', 'cursor')).toBe(list);
  });

  it('serves /api/model-groups from the in-memory catalog unless refresh=1', () => {
    const server = fs.readFileSync(path.join(root, 'src/gateway/server.ts'), 'utf8');
    expect(server).toMatch(/\/api\/model-groups[\s\S]*refresh=1[\s\S]*buildVirtualModels\(\)/);
  });
});
