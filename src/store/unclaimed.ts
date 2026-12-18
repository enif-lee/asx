import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, atomicWriteText, ensureDir, readJsonSafe } from './fsutil.js';
import { withDirLockSync } from './lock.js';
import { getLocksDir, getUnclaimedDir } from './paths.js';

export interface StashEntryMeta {
  id: string;
  accountName: string;
  provider: string;
  consumedFp: string;
  newFp: string;
  reason: string;
  createdAt: string;
}

interface StashManifest {
  version: 1;
  entries: Record<string, StashEntryMeta>;
}

function manifestPath(): string {
  return path.join(getUnclaimedDir(), 'manifest.json');
}

function entryPath(id: string): string {
  return path.join(getUnclaimedDir(), `${id}.enc`);
}

function stashLockDir(): string {
  return path.join(getLocksDir(), 'unclaimed.lock');
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function stashSuccessor(
  accountName: string,
  provider: string,
  consumedFp: string,
  newCredentials: string,
  reason: string,
): string {
  ensureDir(getUnclaimedDir(), 0o700);
  const id = `${Date.now()}-${sha256Hex(newCredentials).slice(0, 12)}-${crypto.randomBytes(3).toString('hex')}`;
  const b64 = Buffer.from(newCredentials, 'utf8').toString('base64');
  atomicWriteText(entryPath(id), b64, 0o600);

  withDirLockSync(stashLockDir(), () => {
    const manifest = readJsonSafe<StashManifest>(manifestPath()) ?? { version: 1, entries: {} };
    manifest.entries[id] = {
      id,
      accountName,
      provider,
      consumedFp,
      newFp: sha256Hex(newCredentials),
      reason,
      createdAt: new Date().toISOString(),
    };
    atomicWriteJson(manifestPath(), manifest, 0o600);
  });

  return id;
}

export function findStashedSuccessor(
  accountName: string,
  provider: string,
  currentFp: string,
): { id: string; credentials: string } | null {
  const manifest = readJsonSafe<StashManifest>(manifestPath());
  if (!manifest?.entries) return null;

  const matches = Object.values(manifest.entries)
    .filter(
      (e) =>
        e.accountName === accountName &&
        e.provider === provider &&
        e.consumedFp === currentFp,
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  for (const meta of matches) {
    try {
      const b64 = fs.readFileSync(entryPath(meta.id), 'utf8').trim();
      const decoded = Buffer.from(b64, 'base64').toString('utf8');
      if (decoded) return { id: meta.id, credentials: decoded };
    } catch {
      // try next
    }
  }
  return null;
}

export function retireStashedSuccessor(id: string): void {
  try {
    fs.unlinkSync(entryPath(id));
  } catch {
    // ignore
  }
  try {
    withDirLockSync(stashLockDir(), () => {
      const manifest = readJsonSafe<StashManifest>(manifestPath());
      if (!manifest?.entries || !(id in manifest.entries)) return;
      delete manifest.entries[id];
      atomicWriteJson(manifestPath(), manifest, 0o600);
    });
  } catch {
    // non-fatal housekeeping
  }
}
