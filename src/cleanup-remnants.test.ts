import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createAsxProgram } from './cli.js';
import { REMOVED_COMMANDS, listProgramCommandNames } from './cli-surface.js';

const srcRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(srcRoot, '..');

function walkFiles(dir: string, acc: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.git') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, acc);
    else if (/\.(ts|md|html)$/.test(ent.name)) acc.push(full);
  }
  return acc;
}

describe('removed exec/sharing remnants', () => {
  it('does not bake OAuth harnesses or npm ci into the vault image', () => {
    const df = fs.readFileSync(path.join(repoRoot, 'docker', 'Dockerfile'), 'utf8');
    expect(df).not.toMatch(/ensure-harnesses/);
    expect(df).not.toMatch(/npm ci/);
    expect(df).toContain('asx-gateway.mjs');
    const bundler = fs.readFileSync(path.join(repoRoot, 'scripts', 'bundle-gateway.mjs'), 'utf8');
    expect(bundler).toContain('vite');
    expect(bundler).not.toContain('esbuild');
    expect(bundler).not.toContain('@rspack/core');
    const vite = fs.readFileSync(path.join(repoRoot, 'vite.config.ts'), 'utf8');
    expect(vite).toContain('asx-gateway.mjs');
    expect(vite).toContain("ssr: true");
    const bin = fs.readFileSync(path.join(srcRoot, 'gateway', 'bin.ts'), 'utf8');
    expect(bin).not.toMatch(/ensureOAuthHarnesses/);
  });

  it('does not ship exec-args, share-symlink, or agent-home modules', () => {
    expect(fs.existsSync(path.join(srcRoot, 'exec-args.ts'))).toBe(false);
    expect(fs.existsSync(path.join(srcRoot, 'exec-args.test.ts'))).toBe(false);
    expect(fs.existsSync(path.join(srcRoot, 'storage', 'shared-state.ts'))).toBe(false);
    expect(fs.existsSync(path.join(srcRoot, 'storage', 'shared-state.test.ts'))).toBe(false);
    expect(fs.existsSync(path.join(srcRoot, 'storage', 'agent-home.ts'))).toBe(false);
    expect(fs.existsSync(path.join(srcRoot, 'storage', 'agent-home.test.ts'))).toBe(false);
  });

  it('does not keep a persistent profiles/.agents adhoc fallback', () => {
    const inject = fs.readFileSync(path.join(srcRoot, 'proxy', 'inject.ts'), 'utf8');
    expect(inject).not.toMatch(/['"`]\.agents['"`]/);
    expect(inject).not.toMatch(/-adhoc/);
    expect(inject).not.toContain('fallbackAgentHome');
    expect(inject).not.toContain('getAsxProfilesDir');
  });

  it('does not export setShare from the account store', async () => {
    const store = await import('./storage/account-store.js');
    expect('setShare' in store).toBe(false);
  });

  it('keeps removed command names unregistered', () => {
    const names = listProgramCommandNames(createAsxProgram());
    for (const gone of REMOVED_COMMANDS) {
      expect(names).not.toContain(gone);
    }
  });

  it('does not instruct users to run asx load, asx exec, or asx sharing', () => {
    const hits: string[] = [];
    for (const file of walkFiles(srcRoot)) {
      if (file.endsWith('.test.ts')) continue;
      const text = fs.readFileSync(file, 'utf8');
      const re = /asx (load|exec|sharing)\b/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        hits.push(`${path.relative(srcRoot, file)}: ${m[0]}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('docs and dashboard do not advertise live sharing/exec/isolated-home product', () => {
    const files = [
      path.join(repoRoot, 'README.md'),
      path.join(repoRoot, 'ARCHITECTURE.md'),
      path.join(srcRoot, 'gateway', 'dashboard-html.ts'),
    ];
    const banned = [
      'Per-profile sharing control',
      'One-off profile runs',
      'asx exec',
      'asx sharing',
      'asx load',
    ];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const phrase of banned) {
        expect(text, `${path.basename(file)} still contains ${phrase}`).not.toContain(phrase);
      }
      // Isolated profile must not be presented as a current type without "legacy"/"leftover"/"ignored".
      if (/\bisolated profile\b/i.test(text)) {
        expect(text).toMatch(/legacy|leftover|ignored/i);
      }
    }
  });
});
