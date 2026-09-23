// Native tool call standard.
//
// Two kinds of provider-native tools cross the proxy, and both go through this
// module instead of per-adapter special cases:
//
//   1. Backend-native ops. Some upstream models are trained on built-in client
//      tools and call them regardless of what the agent declared (Cursor agent.v1
//      exec ops: shell, read_file, grep, ls, ...). The backend decodes the op into
//      a canonical NativeCall, planNativeCall maps it onto one of the agent's own
//      declared tools, the agent runs that tool, and decodeNativeResult turns the
//      agent's result text back into a canonical NativeOutcome the backend encodes
//      as the op's typed result.
//
//   2. Agent-native tool defs. Builtins and custom tools declared in one wire's
//      own schema (Anthropic bash_* / text_editor_*, Codex custom apply_patch,
//      web_search, Gemini google_search) carry CommonToolDef.native. Same-family
//      backends replay the raw def; every other backend asks crossWireTools for
//      the function shape, or drops the tool when it only runs on its home
//      provider. A builtin never becomes a fake function the agent cannot run.
//
// Bindings are detected from the declared tool name + parameter keys, so a
// harness is recognized by what it sends, not by which CLI asx launched.
// Captured declarations live in __fixtures__/harness-tools.json.

import type { CommonToolDef } from './types.js';

export type GrepMode = 'content' | 'files_with_matches' | 'count';

export type NativeCall =
  | { op: 'shell'; command: string; cwd?: string; timeoutMs?: number; description?: string }
  /** offset is a 1-based start line; negative = that many lines from the end. */
  | { op: 'read'; path: string; offset?: number; limit?: number }
  | { op: 'write'; path: string; content: string }
  | { op: 'delete'; path: string }
  | {
    /** No pattern = file search: list files matching glob/type (Cursor's glob tool). */
    op: 'grep'; pattern?: string; path?: string; glob?: string; mode?: GrepMode; caseInsensitive?: boolean;
    before?: number; after?: number; context?: number; type?: string; headLimit?: number; multiline?: boolean;
  }
  | { op: 'ls'; path: string }
  | { op: 'fetch'; url: string };

export type NativeOp = NativeCall['op'];

/** One call to one declared agent tool that performs a canonical op. */
export interface NativePlan {
  call: NativeCall;
  /** Declared tool name the agent will execute. */
  tool: string;
  /** JSON arguments in that tool's own schema. */
  arguments: string;
  /** 'shell' when the op runs as a generated command through the agent's shell tool. */
  via: 'tool' | 'shell';
}

export interface NativeOutcome {
  ok: boolean;
  /** Process exit code (shell-backed plans). */
  exitCode?: number;
  /** Tool output with harness framing (exit-code headers, line numbers, reminders) removed. */
  output: string;
}

const props = (t: CommonToolDef): Record<string, any> => {
  const p = t.parameters?.properties;
  return p && typeof p === 'object' ? p : {};
};
const required = (t: CommonToolDef): string[] => (Array.isArray(t.parameters?.required) ? t.parameters.required : []);

/** POSIX single-quote a shell word. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// --- shell tools ---------------------------------------------------------------

interface ShellBinding {
  match(t: CommonToolDef): boolean;
  args(command: string, c: { cwd?: string; timeoutMs?: number; description?: string }, t: CommonToolDef): Record<string, unknown>;
}

const withCd = (command: string, cwd?: string) => (cwd ? `cd ${shellQuote(cwd)} && ${command}` : command);

/** Fill a required `description` the harness insists on (Grok, Gemini). */
const describe = (t: CommonToolDef, d?: string) => ('description' in props(t) ? { description: d || 'Run shell command' } : {});

// Most specific first. Timeouts only go where the unit is known.
const SHELL_BINDINGS: ShellBinding[] = [
  // Codex unified exec: {cmd, workdir, yield_time_ms}. Codex caps a yield at 30s.
  {
    match: (t) => t.name === 'exec_command' && 'cmd' in props(t),
    args: (command, c) => ({ cmd: command, ...(c.cwd ? { workdir: c.cwd } : {}), yield_time_ms: 30_000 }),
  },
  // Codex legacy shell: argv array.
  {
    match: (t) => t.name === 'shell' && props(t).command?.type === 'array',
    args: (command, c) => ({
      command: ['bash', '-lc', command],
      ...(c.cwd ? { workdir: c.cwd } : {}),
      ...(c.timeoutMs ? { timeout_ms: c.timeoutMs } : {}),
    }),
  },
  // Claude Code Bash: timeout in ms, max 10 minutes.
  {
    match: (t) => t.name === 'Bash' && 'command' in props(t),
    args: (command, c, t) => ({
      command: withCd(command, c.cwd),
      ...describe(t, c.description),
      ...(c.timeoutMs ? { timeout: Math.min(c.timeoutMs, 600_000) } : {}),
    }),
  },
  // Devin exec: {command, workdir}.
  {
    match: (t) => t.name === 'exec' && 'command' in props(t),
    args: (command, c) => ({ command, ...(c.cwd ? { workdir: c.cwd } : {}) }),
  },
  // Grok run_terminal_command, Gemini run_shell_command, Pi bash, and any
  // other shell-named tool taking a string command.
  {
    match: (t) => /^(bash|shell|run_terminal_command|run_terminal_cmd|run_shell_command|run_command|terminal)$/i.test(t.name)
      && props(t).command?.type !== 'array' && 'command' in props(t),
    args: (command, c, t) => ({ command: withCd(command, c.cwd), ...describe(t, c.description) }),
  },
];

function shellTool(tools: CommonToolDef[]): { tool: CommonToolDef; binding: ShellBinding } | null {
  for (const binding of SHELL_BINDINGS) {
    const tool = tools.find((t) => !isHomeOnly(t) && binding.match(t));
    if (tool) return { tool, binding };
  }
  return null;
}

function shellPlan(call: NativeCall, command: string, tools: CommonToolDef[], opts: { cwd?: string; timeoutMs?: number; description?: string } = {}): NativePlan | null {
  const found = shellTool(tools);
  if (!found) return null;
  return {
    call,
    tool: found.tool.name,
    arguments: JSON.stringify(found.binding.args(command, opts, found.tool)),
    via: 'shell',
  };
}

// --- dedicated file / web tools -------------------------------------------------

const PATH_KEYS = ['file_path', 'target_file', 'absolute_path', 'path'];
const CONTENT_KEYS = ['content', 'contents', 'file_text'];

const firstKey = (t: CommonToolDef, keys: string[]) => keys.find((k) => k in props(t));

function namedTool(tools: CommonToolDef[], names: string[], ok: (t: CommonToolDef) => boolean): CommonToolDef | undefined {
  for (const n of names) {
    const t = tools.find((x) => x.name === n && !isHomeOnly(x) && ok(x));
    if (t) return t;
  }
  return undefined;
}

// Claude Code Read/Write, Grok read_file/write, Devin read/write, Pi read/write, Gemini read_file/write_file.
const READ_NAMES = ['Read', 'read', 'read_file'];
const WRITE_NAMES = ['Write', 'write', 'write_file'];
const FETCH_NAMES = ['WebFetch', 'webfetch', 'web_fetch', 'fetch'];

function readPlan(call: Extract<NativeCall, { op: 'read' }>, tools: CommonToolDef[]): NativePlan | null {
  const t = namedTool(tools, READ_NAMES, (x) => !!firstKey(x, PATH_KEYS));
  if (!t || (call.offset !== undefined && call.offset < 0)) return null;
  const p = props(t);
  const args: Record<string, unknown> = { [firstKey(t, PATH_KEYS)!]: call.path };
  // Gemini read_file (absolute_path) counts lines from 0; the rest from 1.
  const zeroBased = 'absolute_path' in p;
  if (call.offset !== undefined && call.offset > 0 && 'offset' in p) args.offset = zeroBased ? call.offset - 1 : call.offset;
  if (call.limit !== undefined && call.limit > 0 && 'limit' in p) args.limit = call.limit;
  return { call, tool: t.name, arguments: JSON.stringify(args), via: 'tool' };
}

function readCommand(call: Extract<NativeCall, { op: 'read' }>): string {
  const p = shellQuote(call.path);
  if (call.offset !== undefined && call.offset < 0) return `tail -n ${-call.offset} -- ${p}`;
  const start = call.offset && call.offset > 0 ? call.offset : 1;
  if (start === 1 && !call.limit) return `cat -- ${p}`;
  const end = call.limit ? String(start + call.limit - 1) : '$';
  return `sed -n '${start},${end}p' -- ${p}`;
}

/** Codex freeform apply_patch: full-content write as an Add File hunk (overwrites). */
export function addFilePatch(path: string, content: string): string {
  const lines = content.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return ['*** Begin Patch', `*** Add File: ${path}`, ...lines.map((l) => `+${l}`), '*** End Patch'].join('\n');
}

function writePlan(call: Extract<NativeCall, { op: 'write' }>, tools: CommonToolDef[]): NativePlan | null {
  const t = namedTool(tools, WRITE_NAMES, (x) => !!firstKey(x, PATH_KEYS) && !!firstKey(x, CONTENT_KEYS));
  if (t) {
    const args = { [firstKey(t, PATH_KEYS)!]: call.path, [firstKey(t, CONTENT_KEYS)!]: call.content };
    return { call, tool: t.name, arguments: JSON.stringify(args), via: 'tool' };
  }
  const patch = tools.find((x) => x.name === 'apply_patch' && (x.native?.kind === 'codex_custom' || 'input' in props(x)));
  if (patch) return { call, tool: patch.name, arguments: JSON.stringify({ input: addFilePatch(call.path, call.content) }), via: 'tool' };
  return null;
}

function writeCommand(call: Extract<NativeCall, { op: 'write' }>): string {
  const p = shellQuote(call.path);
  const b64 = Buffer.from(call.content, 'utf8').toString('base64');
  return `mkdir -p -- "$(dirname -- ${p})" && printf '%s' '${b64}' | base64 --decode > ${p}`;
}

/** Exit code the generated delete command uses for a missing file. */
export const DELETE_NOT_FOUND_EXIT = 3;

function deleteCommand(call: Extract<NativeCall, { op: 'delete' }>): string {
  const p = shellQuote(call.path);
  return `if [ -e ${p} ] || [ -L ${p} ]; then rm -f -- ${p}; else echo "no such file: "${p} >&2; exit ${DELETE_NOT_FOUND_EXIT}; fi`;
}

/** ripgrep command whose output parseRgOutput understands (`file:line:text`, `-l`, `-c`). */
export function grepCommand(call: Extract<NativeCall, { op: 'grep' }>): string {
  const limit = (cmd: string) => (call.headLimit && call.headLimit > 0 ? `${cmd} | head -n ${call.headLimit}` : cmd);
  if (!call.pattern) {
    const f = ['rg', '--files', '--color', 'never'];
    if (call.glob) f.push('--glob', shellQuote(call.glob));
    if (call.type) f.push('--type', shellQuote(call.type));
    f.push('--', shellQuote(call.path || '.'));
    return limit(f.join(' '));
  }
  const mode = call.mode || 'files_with_matches';
  const a = ['rg', '--no-heading', '--with-filename', '--color', 'never'];
  if (mode === 'content') a.push('--line-number', '--field-context-separator', ':');
  if (mode === 'files_with_matches') a.push('--files-with-matches');
  if (mode === 'count') a.push('--count');
  if (call.caseInsensitive) a.push('-i');
  if (call.multiline) a.push('-U', '--multiline-dotall');
  if (call.glob) a.push('--glob', shellQuote(call.glob));
  if (call.type) a.push('--type', shellQuote(call.type));
  if (mode === 'content') {
    if (call.context) a.push('-C', String(call.context));
    if (call.before) a.push('-B', String(call.before));
    if (call.after) a.push('-A', String(call.after));
  }
  a.push('-e', shellQuote(call.pattern), '--', shellQuote(call.path || '.'));
  return limit(a.join(' '));
}

function lsCommand(call: Extract<NativeCall, { op: 'ls' }>): string {
  return `cd -- ${shellQuote(call.path || '.')} && pwd && ls -1Ap`;
}

function fetchPlan(call: Extract<NativeCall, { op: 'fetch' }>, tools: CommonToolDef[]): NativePlan | null {
  const t = namedTool(tools, FETCH_NAMES, (x) => 'url' in props(x));
  if (!t) return null;
  const args: Record<string, unknown> = { url: call.url };
  // Claude Code WebFetch requires a prompt for its summarizer.
  if (required(t).includes('prompt')) args.prompt = 'Return the full page content verbatim.';
  return { call, tool: t.name, arguments: JSON.stringify(args), via: 'tool' };
}

/**
 * Map a canonical native call onto the agent's declared tools. Dedicated tools
 * win (Read, Write, WebFetch, ...); everything else becomes a generated command
 * on the agent's shell tool. null = the agent declares nothing that can run it.
 */
export function planNativeCall(call: NativeCall, tools: CommonToolDef[] | undefined): NativePlan | null {
  const ts = tools || [];
  switch (call.op) {
    case 'shell':
      return shellPlan(call, call.command, ts, { cwd: call.cwd, timeoutMs: call.timeoutMs, description: call.description });
    case 'read':
      return readPlan(call, ts) || shellPlan(call, readCommand(call), ts, { description: `Read ${call.path}` });
    case 'write':
      return writePlan(call, ts) || shellPlan(call, writeCommand(call), ts, { description: `Write ${call.path}` });
    case 'delete':
      return shellPlan(call, deleteCommand(call), ts, { description: `Delete ${call.path}` });
    case 'grep':
      return shellPlan(call, grepCommand(call), ts, {
        description: call.pattern ? `Search for ${call.pattern}` : `Find files ${call.glob || ''}`.trim(),
      });
    case 'ls':
      return shellPlan(call, lsCommand(call), ts, { description: `List ${call.path}` });
    case 'fetch':
      return fetchPlan(call, ts)
        || shellPlan(call, `curl -fsSL --max-time 30 -- ${shellQuote(call.url)}`, ts, { description: `Fetch ${call.url}` });
  }
}

// --- result decoding --------------------------------------------------------------

const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>\n?/g;

// Codex unified exec frames output as `Chunk ID / Wall time / Process exited with
// code N / Original token count / Output:`; Claude Code prefixes failures with
// `Exit code N`; the legacy Codex shell prints `Exit code: N` + `Wall time`.
const SHELL_HEADER_RE = /^(?:Chunk ID|Wall time|Process exited with code|Process running with session ID|Original token count|Exit code|Total output lines)\b/;
const EXIT_RE = /(?:exited with code|Exit code:?)\s*(-?\d+)/i;

export function parseShellOutput(text: string, isError: boolean): NativeOutcome {
  let body = text || '';
  let code: number | undefined;
  try {
    const j = JSON.parse(body);
    if (j && typeof j === 'object' && typeof j.output === 'string') {
      body = j.output;
      const c = j.metadata?.exit_code ?? j.exit_code;
      if (typeof c === 'number') code = c;
    }
  } catch { /* plain text */ }
  const lines = body.split('\n');
  let i = 0;
  while (i < lines.length && i < 8 && SHELL_HEADER_RE.test(lines[i])) {
    const m = EXIT_RE.exec(lines[i]);
    if (m && code === undefined) code = Number(m[1]);
    i++;
  }
  if (i > 0 && lines[i] === 'Output:') i++;
  if (i > 0) body = lines.slice(i).join('\n');
  if (code === undefined || (isError && code === 0)) code = isError ? 1 : 0;
  return { ok: code === 0, exitCode: code, output: body };
}

// Line-number gutters harness read tools add: `     1\t`, `1→`, `     1|`, `L1:`.
const GUTTERS = [/^\s*\d+\t/, /^\s*\d+→/, /^\s*\d+\|/, /^L\d+:/];

/** Remove a read tool's line-number gutter when every line carries the same one. */
export function stripLineNumbers(text: string): string {
  const lines = text.split('\n');
  const body = lines.filter((l) => l !== '');
  if (!body.length) return text;
  const g = GUTTERS.find((re) => body.every((l) => re.test(l)));
  return g ? lines.map((l) => l.replace(g, '')).join('\n') : text;
}

/** The agent's tool result for a plan -> canonical outcome. */
export function decodeNativeResult(plan: NativePlan, text: string, isError: boolean): NativeOutcome {
  const clean = (text || '').replace(REMINDER_RE, '');
  if (plan.via === 'shell') return parseShellOutput(clean, isError);
  if (plan.call.op === 'read' && !isError) return { ok: true, output: stripLineNumbers(clean) };
  return { ok: !isError, output: clean };
}

/** True when a failure text means the path does not exist. */
export function isNotFound(text: string): boolean {
  return /no such file|does not exist|not found|ENOENT/i.test(text);
}

export interface GrepHits {
  files: string[];
  counts: Array<{ file: string; count: number }>;
  matches: Array<{ file: string; line: number; content: string }>;
}

/** Parse grepCommand output for the given mode. */
export function parseRgOutput(mode: GrepMode, text: string): GrepHits {
  const hits: GrepHits = { files: [], counts: [], matches: [] };
  for (const line of text.split('\n')) {
    if (!line || line === '--') continue;
    if (mode === 'files_with_matches') {
      hits.files.push(line);
    } else if (mode === 'count') {
      const m = /^(.*):(\d+)$/.exec(line);
      if (m) hits.counts.push({ file: m[1], count: Number(m[2]) });
    } else {
      const m = /^(.*?):(\d+):(.*)$/.exec(line);
      if (m) hits.matches.push({ file: m[1], line: Number(m[2]), content: m[3] });
    }
  }
  if (mode === 'content') hits.files = [...new Set(hits.matches.map((m) => m.file))];
  if (mode === 'count') hits.files = hits.counts.map((c) => c.file);
  return hits;
}

/** Parse lsCommand output: first line is the absolute dir, then `ls -1Ap` entries. */
export function parseLsOutput(text: string): { absPath: string; dirs: string[]; files: string[] } {
  const [absPath = '', ...entries] = text.split('\n').filter((l) => l !== '');
  const dirs = entries.filter((e) => e.endsWith('/')).map((e) => e.slice(0, -1));
  const files = entries.filter((e) => !e.endsWith('/'));
  return { absPath, dirs, files };
}

// --- cross-wire tool defs ---------------------------------------------------------

// Anthropic client builtins have published input schemas, so function-wire
// backends can call them and the harness still executes its own builtin.
const ANTHROPIC_BUILTINS: Array<{ type: RegExp; description: string; parameters: (type: string) => any }> = [
  {
    type: /^bash_/,
    description: 'Run a command in a persistent bash shell.',
    parameters: () => ({
      type: 'object',
      properties: { command: { type: 'string' }, restart: { type: 'boolean' } },
    }),
  },
  {
    type: /^text_editor_/,
    description: 'View, create and edit files.',
    parameters: (type) => ({
      type: 'object',
      properties: {
        command: { type: 'string', enum: ['view', 'create', 'str_replace', 'insert', ...(/2024|20250124/.test(type) ? ['undo_edit'] : [])] },
        path: { type: 'string' },
        file_text: { type: 'string' },
        old_str: { type: 'string' },
        new_str: { type: 'string' },
        insert_line: { type: 'integer' },
        view_range: { type: 'array', items: { type: 'integer' } },
      },
      required: ['command', 'path'],
    }),
  },
];

/** Function shape of a declared tool for a backend outside its wire family; null = home-provider only. */
export function crossWireFunctionTool(t: CommonToolDef): CommonToolDef | null {
  if (!t.native) return t;
  const base = { name: t.name, ...(t.description ? { description: t.description } : {}) };
  if (t.native.kind === 'codex_custom' && t.parameters) return { ...base, parameters: t.parameters };
  if (t.native.kind === 'anthropic_builtin') {
    const type = String((t.native.raw as any)?.type || t.builtinType || '');
    const b = ANTHROPIC_BUILTINS.find((x) => x.type.test(type));
    if (b) return { name: t.name, description: t.description || b.description, parameters: b.parameters(type) };
  }
  return null;
}

// ── Argument aliases ─────────────────────────────────────────────────────────
// Backend models trained on their own client tools keep using those argument
// names against a harness schema (Cursor Composer sends `command` to Codex's
// `exec_command`, which requires `cmd`). An undeclared key is renamed to an
// absent declared sibling of the same group; declared keys are never touched.

const ARG_ALIASES: string[][] = [
  ['cmd', 'command'],
  ['workdir', 'cwd', 'working_directory', 'directory'],
  ['file_path', 'path', 'target_file', 'absolute_path', 'filePath'],
  ['content', 'contents', 'file_text'],
  ['old_string', 'old_str'],
  ['new_string', 'new_str'],
];

/** Rename undeclared alias keys in a finished call's JSON args to the tool's declared names. */
export function repairToolArguments(name: string, args: string, tools: CommonToolDef[] | undefined): string {
  const props = (tools?.find((t) => t.name === name)?.parameters as any)?.properties;
  if (!props || typeof props !== 'object') return args;
  let obj: Record<string, unknown>;
  try { obj = JSON.parse(args); } catch { return args; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return args;
  let changed = false;
  for (const key of Object.keys(obj)) {
    if (key in props) continue;
    const target = ARG_ALIASES.find((g) => g.includes(key))?.find((k) => k in props && !(k in obj));
    if (!target) continue;
    obj[target] = obj[key];
    delete obj[key];
    changed = true;
  }
  return changed ? JSON.stringify(obj) : args;
}

/** crossWireFunctionTool over a tool list (undefined when nothing survives). */
export function crossWireTools(tools?: CommonToolDef[]): CommonToolDef[] | undefined {
  const out = (tools || []).map(crossWireFunctionTool).filter((t): t is CommonToolDef => !!t);
  return out.length ? out : undefined;
}

/** A declared tool only its home provider can run (no function shape). */
function isHomeOnly(t: CommonToolDef): boolean {
  return !!t.native && crossWireFunctionTool(t) === null;
}
