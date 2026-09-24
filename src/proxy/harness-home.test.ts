import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isAsxScratchPath,
  isSymlinkTo,
  overlayJsonObject,
  overlayToml,
  resolveUserHarnessHome,
  shareHarnessHome,
} from './harness-home.js';

describe('resolveUserHarnessHome', () => {
  it('ignores empty env so tests never attach the developer profile', () => {
    expect(resolveUserHarnessHome({}, 'GROK_HOME', '.grok')).toBeUndefined();
  });

  it('uses env.HOME fallback and env key when not an asx scratch', () => {
    expect(resolveUserHarnessHome({ HOME: '/Users/x' }, 'GROK_HOME', '.grok')).toBe('/Users/x/.grok');
    expect(resolveUserHarnessHome({ HOME: '/Users/x', GROK_HOME: '/opt/grok' }, 'GROK_HOME', '.grok')).toBe('/opt/grok');
    expect(resolveUserHarnessHome({ HOME: '/tmp/asx-gw-grok-abc', GROK_HOME: '/tmp/asx-gw-grok-abc/grok' }, 'GROK_HOME', '.grok')).toBeUndefined();
  });

  it('detects asx scratch paths', () => {
    expect(isAsxScratchPath('/tmp/asx-gw-grok-XXXX/grok')).toBe(true);
    expect(isAsxScratchPath('/tmp/asx-devin-xdg-abc')).toBe(true);
    expect(isAsxScratchPath('/Users/x/.grok')).toBe(false);
  });
});

describe('shareHarnessHome', () => {
  it('symlinks sessions/hooks and copies config.toml; never shares auth', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-share-'));
    const user = path.join(root, 'user');
    const scratch = path.join(root, 'scratch');
    fs.mkdirSync(path.join(user, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(user, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(user, 'sessions', 'a.json'), '{"id":1}\n');
    fs.writeFileSync(path.join(user, 'hooks', 'pre.sh'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(user, 'config.toml'), '[ui]\nyolo = true\n');
    fs.writeFileSync(path.join(user, 'auth.json'), '{"secret":"no"}\n');
    try {
      shareHarnessHome(user, scratch);
      expect(isSymlinkTo(path.join(scratch, 'sessions'), path.join(user, 'sessions'))).toBe(true);
      expect(isSymlinkTo(path.join(scratch, 'hooks'), path.join(user, 'hooks'))).toBe(true);
      expect(fs.readFileSync(path.join(scratch, 'sessions', 'a.json'), 'utf8')).toContain('"id":1');
      expect(fs.lstatSync(path.join(scratch, 'config.toml')).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(scratch, 'config.toml'), 'utf8')).toContain('yolo = true');
      expect(fs.existsSync(path.join(scratch, 'auth.json'))).toBe(false);

      fs.writeFileSync(path.join(scratch, 'config.toml'), '[models]\ndefault = "asx"\n');
      fs.rmSync(scratch, { recursive: true, force: true });
      expect(fs.existsSync(path.join(user, 'sessions', 'a.json'))).toBe(true);
      expect(fs.readFileSync(path.join(user, 'config.toml'), 'utf8')).toContain('yolo = true');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('shareHarnessHome ensureDirs', () => {
  it('creates missing session dirs in the user home so the scratch home links them', () => {
    const user = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-user-'));
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-scratch-'));
    fs.writeFileSync(path.join(user, 'state_5.sqlite'), '');
    shareHarnessHome(user, scratch, { ensureDirs: ['sessions'] });
    expect(fs.statSync(path.join(user, 'sessions')).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(scratch, 'sessions')).isSymbolicLink()).toBe(true);
    fs.writeFileSync(path.join(scratch, 'sessions', 'rollout.jsonl'), 'x');
    fs.rmSync(scratch, { recursive: true, force: true });
    expect(fs.existsSync(path.join(user, 'sessions', 'rollout.jsonl'))).toBe(true);
  });
});

describe('overlayToml', () => {
  it('keeps user tables and array-of-tables while pinning models/ui', () => {
    const src = `[hints]
worktree_tip_dismissed = true

[ui]
max_thoughts_width = 120
permission_mode = "default"

[models]
default = "grok-4.6"
default_reasoning_effort = "xhigh"

[[marketplace.sources]]
name = "xAI Official"
`;
    const out = overlayToml(src, {
      tables: {
        models: {
          default: '"personal.grok Grok 4.5"',
          allowed_models: '["personal.grok Grok 4.5"]',
        },
        ui: { permission_mode: '"always-approve"' },
      },
      replaceTables: {
        'model."personal.grok Grok 4.5"': {
          model: '"personal.grok Grok 4.5"',
          base_url: '"http://127.0.0.1:8080/v1"',
          api_key: '"asx-proxy-dummy"',
          api_backend: '"chat_completions"',
        },
      },
    });
    expect(out).toContain('worktree_tip_dismissed = true');
    expect(out).toContain('default_reasoning_effort = "xhigh"');
    expect(out).toContain('default = "personal.grok Grok 4.5"');
    expect(out).toContain('allowed_models = ["personal.grok Grok 4.5"]');
    expect(out).not.toMatch(/^default = "grok-4\.6"$/m);
    expect(out).toContain('permission_mode = "always-approve"');
    expect(out).toContain('max_thoughts_width = 120');
    expect(out).toContain('[[marketplace.sources]]');
    expect(out).toContain('name = "xAI Official"');
    expect(out).toContain('[model."personal.grok Grok 4.5"]');
    expect(out).toContain('api_key = "asx-proxy-dummy"');
  });

  it('upserts Codex preamble keys without dropping later tables', () => {
    const src = `model = "gpt-5"
notify = true

[mcp_servers.gh]
command = "gh"
`;
    const out = overlayToml(src, {
      preamble: {
        model: '"personal.codex GPT 5.6 Sol"',
        model_provider: '"asx-proxy"',
        requires_openai_auth: 'false',
      },
      replaceTables: {
        'model_providers.asx-proxy': {
          name: '"ASX Proxy"',
          base_url: '"http://127.0.0.1:1/v1"',
          env_key: '"ASX_PROXY_API_KEY"',
          wire_api: '"responses"',
          requires_openai_auth: 'false',
        },
      },
    });
    expect(out).toContain('model = "personal.codex GPT 5.6 Sol"');
    expect(out).toContain('notify = true');
    expect(out).toContain('[mcp_servers.gh]');
    expect(out).toContain('[model_providers.asx-proxy]');
    expect(out).toContain('wire_api = "responses"');
  });
});

describe('overlayJsonObject', () => {
  it('shallow-merges nested objects so user display settings survive', () => {
    const out = overlayJsonObject(
      { display: { mode: 'zen', showThinkingBlocks: false }, model: { modelId: 'old' } },
      { model: { modelId: 'asx-one', displayName: 'asx-one' } },
    );
    expect(out.display).toEqual({ mode: 'zen', showThinkingBlocks: false });
    expect(out.model).toEqual({ modelId: 'asx-one', displayName: 'asx-one' });
  });
});
