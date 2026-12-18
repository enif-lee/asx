import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, ensureDir, isSymlink, readJsonSafe, symlinkPointsTo } from '../store/fsutil.js';
import { getDefaultClaudeHome, getDefaultCodexHome } from '../store/paths.js';

const SHARE_MANIFEST = '.asx-shared.json';

// Non-secret config & customization items only. History/sessions are NEVER shared.
const CLAUDE_SHARED_ITEMS = [
  'settings.json',
  'keybindings.json',
  'CLAUDE.md',
  'skills',
  'commands',
  'agents',
  'rules',
] as const;

const CODEX_SHARED_ITEMS = ['skills', 'AGENTS.md'] as const;

interface ShareManifest {
  version: 1;
  linked: string[];
}

function readManifest(profileDir: string): ShareManifest {
  return readJsonSafe<ShareManifest>(path.join(profileDir, SHARE_MANIFEST)) ?? { version: 1, linked: [] };
}

function writeManifest(profileDir: string, linked: string[]): void {
  atomicWriteJson(path.join(profileDir, SHARE_MANIFEST), { version: 1, linked }, 0o600);
}

/**
 * Sync non-secret user settings & skills from default harness home into an isolated profile.
 * Never touches user-owned files inside the profile and never shares history/sessions.
 */
export function syncSharedSettings(
  provider: string,
  profileDir: string,
  enabled: boolean,
): void {
  const sourceHome =
    provider === 'claude'
      ? getDefaultClaudeHome()
      : provider === 'codex'
        ? getDefaultCodexHome()
        : null;
  if (!sourceHome) return;

  const items = provider === 'claude' ? CLAUDE_SHARED_ITEMS : CODEX_SHARED_ITEMS;
  ensureDir(profileDir, 0o700);
  const manifest = readManifest(profileDir);

  if (!enabled) {
    for (const name of manifest.linked) {
      const dest = path.join(profileDir, name);
      if (isSymlink(dest)) {
        try {
          fs.unlinkSync(dest);
        } catch {
          // ignore
        }
      }
    }
    writeManifest(profileDir, []);
    return;
  }

  const nextLinked: string[] = [];
  for (const name of items) {
    const src = path.join(sourceHome, name);
    const dest = path.join(profileDir, name);

    if (!fs.existsSync(src)) {
      if (manifest.linked.includes(name) && isSymlink(dest)) {
        try {
          fs.unlinkSync(dest);
        } catch {
          // ignore
        }
      }
      continue;
    }

    if (symlinkPointsTo(dest, src)) {
      nextLinked.push(name);
      continue;
    }

    if (fs.existsSync(dest) || isSymlink(dest)) {
      // Only replace links that asx previously created; preserve user's own files
      if (manifest.linked.includes(name) && isSymlink(dest)) {
        try {
          fs.unlinkSync(dest);
        } catch {
          continue;
        }
      } else {
        continue;
      }
    }

    try {
      const isDir = fs.statSync(src).isDirectory();
      fs.symlinkSync(src, dest, isDir ? 'dir' : 'file');
      nextLinked.push(name);
    } catch {
      // non-fatal on restricted filesystems
    }
  }

  writeManifest(profileDir, nextLinked);
}
