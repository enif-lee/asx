import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import harnesses from './__fixtures__/harness-tools.json';
import { claudeAgent } from './adapters/claude.js';
import { codexAgent } from './adapters/codex.js';
import { grokAgent } from './adapters/grok.js';
import { devinToolsFromCommon } from './adapters/devin.js';
import { pickBackend } from './adapters/index.js';
import type { CommonToolDef } from './types.js';
import {
  addFilePatch,
  crossWireFunctionTool,
  crossWireTools,
  decodeNativeResult,
  grepCommand,
  parseLsOutput,
  parseRgOutput,
  parseShellOutput,
  planNativeCall,
  repairToolArguments,
  stripLineNumbers,
  type NativeCall,
} from './native-tools.js';
import { toolAccumulator } from './server.js';

// Each harness's captured declarations, parsed by its own agent adapter.
const TOOLS: Record<string, CommonToolDef[]> = {
  claude: claudeAgent.parseRequest('/v1/messages', { model: 'm', messages: [], tools: harnesses.claude.tools }).tools!,
  codex: codexAgent.parseRequest('/v1/responses', { model: 'm', input: [], tools: harnesses.codex.tools }).tools!,
  grok: grokAgent.parseRequest('/v1/chat/completions', { model: 'm', messages: [], tools: harnesses.grok.tools }).tools!,
  devin: harnesses.devin.tools as CommonToolDef[],
};

const CALLS: Record<string, NativeCall> = {
  shell: { op: 'shell', command: 'ls -la', cwd: '/repo', timeoutMs: 20_000 },
  read: { op: 'read', path: '/repo/a.ts', offset: 10, limit: 5 },
  write: { op: 'write', path: '/repo/a.ts', content: 'x\ny\n' },
  delete: { op: 'delete', path: '/repo/a.ts' },
  grep: { op: 'grep', pattern: 'foo', path: '/repo', mode: 'content' },
  ls: { op: 'ls', path: '/repo' },
  fetch: { op: 'fetch', url: 'https://example.com' },
};

const plan = (h: string, op: string) => planNativeCall(CALLS[op], TOOLS[h]);
const args = (h: string, op: string) => JSON.parse(plan(h, op)!.arguments);

describe('native tool bindings per harness (captured declarations)', () => {
  it('routes every canonical op to a declared tool on every harness', () => {
    const expected: Record<string, Record<string, string>> = {
      claude: { shell: 'Bash', read: 'Read', write: 'Write', delete: 'Bash', grep: 'Bash', ls: 'Bash', fetch: 'WebFetch' },
      codex: { shell: 'exec_command', read: 'exec_command', write: 'apply_patch', delete: 'exec_command', grep: 'exec_command', ls: 'exec_command', fetch: 'exec_command' },
      grok: { shell: 'run_terminal_command', read: 'read_file', write: 'write', delete: 'run_terminal_command', grep: 'run_terminal_command', ls: 'run_terminal_command', fetch: 'run_terminal_command' },
      devin: { shell: 'exec', read: 'read', write: 'write', delete: 'exec', grep: 'exec', ls: 'exec', fetch: 'webfetch' },
    };
    for (const [h, ops] of Object.entries(expected)) {
      for (const [op, tool] of Object.entries(ops)) {
        expect(plan(h, op)?.tool, `${h}.${op}`).toBe(tool);
      }
    }
  });

  it('fills each harness shell schema (cwd, timeout units, required description)', () => {
    expect(args('codex', 'shell')).toEqual({ cmd: 'ls -la', workdir: '/repo', yield_time_ms: 30_000 });
    expect(args('claude', 'shell')).toEqual({ command: "cd '/repo' && ls -la", description: 'Run shell command', timeout: 20_000 });
    expect(args('grok', 'shell')).toEqual({ command: "cd '/repo' && ls -la", description: 'Run shell command' });
    expect(args('devin', 'shell')).toEqual({ command: 'ls -la', workdir: '/repo' });
  });

  it('maps read ranges onto each read tool and a sed range on codex', () => {
    expect(args('claude', 'read')).toEqual({ file_path: '/repo/a.ts', offset: 10, limit: 5 });
    expect(args('grok', 'read')).toEqual({ target_file: '/repo/a.ts', offset: 10, limit: 5 });
    expect(args('devin', 'read')).toEqual({ file_path: '/repo/a.ts', offset: 10, limit: 5 });
    expect(args('codex', 'read').cmd).toBe("sed -n '10,14p' -- '/repo/a.ts'");
    expect(JSON.parse(planNativeCall({ op: 'read', path: '/a' }, TOOLS.codex)!.arguments).cmd).toBe("cat -- '/a'");
  });

  it('writes through codex apply_patch as an Add File hunk', () => {
    expect(args('codex', 'write')).toEqual({ input: '*** Begin Patch\n*** Add File: /repo/a.ts\n+x\n+y\n*** End Patch' });
    expect(args('claude', 'write')).toEqual({ file_path: '/repo/a.ts', content: 'x\ny\n' });
  });

  it('supplies the prompt Claude Code WebFetch requires', () => {
    expect(args('claude', 'fetch')).toEqual({ url: 'https://example.com', prompt: expect.any(String) });
    expect(args('devin', 'fetch')).toEqual({ url: 'https://example.com' });
  });

  it('returns null when the agent declares no usable tool', () => {
    expect(planNativeCall(CALLS.shell, [{ name: 'todo_write', parameters: { type: 'object', properties: {} } }])).toBeNull();
    expect(planNativeCall(CALLS.read, undefined)).toBeNull();
    // A home-provider builtin (codex web_search) is never picked as a shell.
    expect(planNativeCall(CALLS.shell, [{ name: 'shell', native: { kind: 'codex_builtin', raw: {} } }])).toBeNull();
  });

  it('recognizes Gemini / Pi style shells and Gemini 0-based read offsets', () => {
    const gemini: CommonToolDef[] = [
      { name: 'run_shell_command', parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' }, directory: { type: 'string' } } } },
      { name: 'read_file', parameters: { type: 'object', properties: { absolute_path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } } } },
    ];
    expect(JSON.parse(planNativeCall(CALLS.shell, gemini)!.arguments).command).toBe("cd '/repo' && ls -la");
    expect(JSON.parse(planNativeCall(CALLS.read, gemini)!.arguments)).toEqual({ absolute_path: '/repo/a.ts', offset: 9, limit: 5 });
    const pi: CommonToolDef[] = [{ name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'number' } } } }];
    expect(planNativeCall(CALLS.shell, pi)?.tool).toBe('bash');
  });
});

describe('native result decoding', () => {
  it('unwraps codex unified-exec framing', () => {
    const text = 'Chunk ID: 3a1f\nWall time: 0.0100 seconds\nProcess exited with code 2\nOriginal token count: 3\nOutput:\nboom\n';
    expect(parseShellOutput(text, false)).toEqual({ ok: false, exitCode: 2, output: 'boom\n' });
  });

  it('reads Claude Code `Exit code N` failures and plain successes', () => {
    expect(parseShellOutput('Exit code 1\nnope', true)).toEqual({ ok: false, exitCode: 1, output: 'nope' });
    expect(parseShellOutput('hello', false)).toEqual({ ok: true, exitCode: 0, output: 'hello' });
    expect(parseShellOutput('bad', true)).toEqual({ ok: false, exitCode: 1, output: 'bad' });
  });

  it('reads legacy codex JSON shell output', () => {
    expect(parseShellOutput(JSON.stringify({ output: 'hi', metadata: { exit_code: 0 } }), false)).toEqual({ ok: true, exitCode: 0, output: 'hi' });
  });

  it('strips read gutters and system reminders', () => {
    expect(stripLineNumbers('     1\tfoo\n     2\tbar')).toBe('foo\nbar');
    expect(stripLineNumbers('1→a\n2→b\n')).toBe('a\nb\n');
    expect(stripLineNumbers('plain\n  2\tmixed')).toBe('plain\n  2\tmixed');
    const p = planNativeCall(CALLS.read, TOOLS.claude)!;
    expect(decodeNativeResult(p, '    10\tx\n<system-reminder>be safe</system-reminder>\n', false)).toEqual({ ok: true, output: 'x\n' });
  });
});

describe('generated shell commands against a real shell', () => {
  let dir: string;
  const sh = (cmd: string) => {
    try {
      return { code: 0, out: execFileSync('bash', ['-c', cmd], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e: any) {
      return { code: e.status as number, out: String(e.stdout || '') };
    }
  };
  const cmdOf = (call: NativeCall) => JSON.parse(planNativeCall(call, TOOLS.devin)!.arguments).command as string;
  const hasRg = (() => { try { execFileSync('rg', ['--version']); return true; } catch { return false; } })();

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asx-native-'));
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\nfoo one\nbeta\n');
    fs.writeFileSync(path.join(dir, 'sub', 'b:odd.txt'), 'foo two\nfoo three\n');
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.skipIf(!hasRg)('grep content / files / count parse back into hits', () => {
    const content = sh(grepCommand({ op: 'grep', pattern: 'foo', path: '.', mode: 'content' }));
    const hits = parseRgOutput('content', content.out);
    expect(hits.matches).toEqual(expect.arrayContaining([
      { file: './a.txt', line: 2, content: 'foo one' },
      { file: './sub/b:odd.txt', line: 2, content: 'foo three' },
    ]));
    expect(parseRgOutput('files_with_matches', sh(grepCommand({ op: 'grep', pattern: 'foo', path: '.' })).out).files.sort())
      .toEqual(['./a.txt', './sub/b:odd.txt']);
    expect(parseRgOutput('count', sh(grepCommand({ op: 'grep', pattern: 'foo', path: '.', mode: 'count' })).out).counts)
      .toEqual(expect.arrayContaining([{ file: './sub/b:odd.txt', count: 2 }]));
    expect(sh(grepCommand({ op: 'grep', pattern: 'zzz', path: '.' }))).toEqual({ code: 1, out: '' });
  });

  it.skipIf(!hasRg)('pattern-less grep lists files matching the glob', () => {
    const out = sh(grepCommand({ op: 'grep', path: '.', glob: '**/*odd*' })).out;
    expect(parseRgOutput('files_with_matches', out).files).toEqual(['./sub/b:odd.txt']);
    expect(parseRgOutput('files_with_matches', sh(grepCommand({ op: 'grep', path: '.', glob: '*.txt', headLimit: 1 })).out).files)
      .toHaveLength(1);
  });

  it('ls lists the absolute dir, subdirs and files', () => {
    const ls = parseLsOutput(sh(cmdOf({ op: 'ls', path: dir })).out);
    expect(fs.realpathSync(ls.absPath)).toBe(fs.realpathSync(dir));
    expect(ls.dirs).toEqual(['sub']);
    expect(ls.files).toEqual(['a.txt']);
  });

  it('write via base64 preserves content exactly; delete reports missing files', () => {
    const content = "it's \"quoted\" $HOME `x`\nno trailing newline";
    const target = path.join(dir, 'new', 'w.txt');
    const plain: CommonToolDef[] = [{ name: 'exec', parameters: { type: 'object', properties: { command: { type: 'string' } } } }];
    const w = JSON.parse(planNativeCall({ op: 'write', path: target, content }, plain)!.arguments).command;
    expect(sh(w).code).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe(content);
    expect(sh(cmdOf({ op: 'delete', path: target })).code).toBe(0);
    expect(fs.existsSync(target)).toBe(false);
    expect(sh(cmdOf({ op: 'delete', path: target })).code).toBe(3);
  });

  it('read commands honor ranges', () => {
    const codexRead = (call: NativeCall) => JSON.parse(planNativeCall(call, TOOLS.codex)!.arguments).cmd;
    expect(sh(codexRead({ op: 'read', path: 'a.txt', offset: 2, limit: 1 })).out).toBe('foo one\n');
    expect(sh(codexRead({ op: 'read', path: 'a.txt', offset: -1 })).out).toBe('beta\n');
  });
});

describe('argument alias repair', () => {
  it('renames backend-habit keys onto the declared schema', () => {
    // Cursor Composer calling codex exec_command with its own shell arg names (seen live).
    expect(JSON.parse(repairToolArguments('exec_command', '{"command":"ls","description":"x","cwd":"/r"}', TOOLS.codex)))
      .toEqual({ cmd: 'ls', description: 'x', workdir: '/r' });
    expect(JSON.parse(repairToolArguments('read_file', '{"path":"/a","offset":2}', TOOLS.grok))).toEqual({ target_file: '/a', offset: 2 });
    expect(JSON.parse(repairToolArguments('Write', '{"path":"/a","contents":"x"}', TOOLS.claude))).toEqual({ file_path: '/a', content: 'x' });
  });

  it('leaves valid calls, declared keys and unknown tools untouched', () => {
    const ok = '{"cmd":"ls","workdir":"/r"}';
    expect(repairToolArguments('exec_command', ok, TOOLS.codex)).toBe(ok);
    // `command` alongside the declared `cmd`: both kept; the declared one wins.
    expect(repairToolArguments('exec_command', '{"cmd":"a","command":"b"}', TOOLS.codex)).toBe('{"cmd":"a","command":"b"}');
    expect(repairToolArguments('Bash', '{"command":"ls"}', TOOLS.claude)).toBe('{"command":"ls"}');
    expect(repairToolArguments('nope', '{"command":"ls"}', TOOLS.codex)).toBe('{"command":"ls"}');
    expect(repairToolArguments('exec_command', 'not json', TOOLS.codex)).toBe('not json');
  });

  it('applies when the proxy finalizes streamed tool calls', () => {
    const acc = toolAccumulator(TOOLS.codex);
    acc.push({ index: 0, id: 'c1', name: 'exec_command', argsDelta: '{"command":' });
    acc.push({ index: 0, argsDelta: '"pwd"}' });
    expect(acc.list()[0].arguments).toBe('{"cmd":"pwd"}');
  });
});

describe('cross-wire tool defs', () => {
  it('keeps codex custom tools as their {input} function', () => {
    const patch = TOOLS.codex.find((t) => t.name === 'apply_patch')!;
    expect(crossWireFunctionTool(patch)).toMatchObject({ name: 'apply_patch', parameters: { required: ['input'] } });
    expect(crossWireFunctionTool(patch)?.native).toBeUndefined();
  });

  it('drops home-provider builtins (web_search, tool_search) and keeps plain functions', () => {
    const names = crossWireTools(TOOLS.codex)!.map((t) => t.name);
    expect(names).toContain('exec_command');
    expect(names).toContain('apply_patch');
    expect(names).not.toContain('web_search');
    expect(names).not.toContain('tool_search');
  });

  it('gives anthropic text_editor its published schema', () => {
    const t = claudeAgent.parseRequest('/v1/messages', { messages: [], tools: [{ type: 'text_editor_20250728', name: 'str_replace_based_edit_tool' }] }).tools![0];
    const f = crossWireFunctionTool(t)!;
    expect(f.parameters.required).toEqual(['command', 'path']);
    expect(f.parameters.properties.command.enum).toEqual(['view', 'create', 'str_replace', 'insert']);
  });

  it('every cross-wire backend receives codex apply_patch and none receives web_search', () => {
    const req = { model: 'claude-sonnet-4-5', stream: true, messages: [{ role: 'user' as const, content: 'hi' }], tools: TOOLS.codex };
    const names = (b: string, body: any): string[] => {
      if (b === 'agy') return (body.request?.tools || body.tools || []).flatMap((t: any) => (t.functionDeclarations || []).map((f: any) => f.name));
      return (body.tools || []).map((t: any) => t.name || t.function?.name || t.type);
    };
    for (const b of ['claude', 'grok', 'zai', 'agy']) {
      const cred = b === 'agy' ? JSON.stringify({ access_token: 't', project: 'p' }) : 'tok';
      const body = JSON.parse(pickBackend(b)!.buildRequest(req, cred).body as string);
      const got = names(b, body);
      expect(got, b).toContain('apply_patch');
      // claude and grok run web_search server-side (Anthropic tool / xAI Responses).
      if (b !== 'claude' && b !== 'grok') expect(got, b).not.toContain('web_search');
    }
    expect(devinToolsFromCommon(TOOLS.codex)!.map((t) => t.name)).toContain('apply_patch');
    expect(devinToolsFromCommon(TOOLS.codex)!.map((t) => t.name)).not.toContain('web_search');
  });

  it('addFilePatch handles empty content', () => {
    expect(addFilePatch('/x', '')).toBe('*** Begin Patch\n*** Add File: /x\n*** End Patch');
  });
});
