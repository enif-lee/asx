#!/usr/bin/env node
// Native tool / harness feature verification across backends.
//
//   npx vite-node scripts/verify-native-features.mjs [--harness claude,codex,grok]
//     [--backend claude,codex,grok,cursor] [--only <id>,...] [--json out.json]
//
// Each scenario drives the real harness binary through the gateway (same launch
// plan as `asx <harness>`), in a fresh temp dir, and checks files the task must
// leave behind (plus harness output markers where a file alone could be faked):
//
//   edit        harness-native edit tool (Claude Edit / Codex apply_patch / Grok search_replace)
//   image       image input (Claude Read png / Codex view_image / Grok read_file png)
//   webfetch    fetch a URL (Claude WebFetch / shell curl elsewhere)
//   websearch   server-side web search (Claude WebSearch / Codex web_search / Grok web_search)
//   compact     /compact mid-session, then recall a secret from before it
//   marathon    10 turns on one session, a tool call each turn, recall at the end
//   restart     gateway restart between turns of one session
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomBytes } from 'node:crypto';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const { planHostAgentLaunch } = await import(path.join(ROOT, 'src/gateway/launch.ts'));
const GATEWAY = process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080';
const TURN_TIMEOUT_MS = 480_000;

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const list = (n, d) => (opt(n) ? opt(n).split(',').filter(Boolean) : d);
const HARNESSES = list('harness', ['claude', 'codex', 'grok']);
const BACKENDS = list('backend', ['claude', 'codex', 'grok']);
const ONLY = list('only', []);
const KINDS = list('kind', ['edit', 'image', 'webfetch', 'websearch', 'compact', 'marathon', 'restart']);
const JSON_OUT = opt('json');

const BACKEND = {
  claude: { profile: 'edr.claude', model: 'edr.claude Claude Sonnet 5' },
  codex: { profile: 'ef.codex', model: 'ef.codex GPT 5.5' },
  grok: { profile: 'pg', model: 'pg Grok 4.7' },
  cursor: { profile: 'pc', model: 'pc Composer 2.5' },
};

// --- tiny PNG writer (solid colour square) ------------------------------------
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function pngSquare(file, [r, g, b], size = 96) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3).map((_, i) => [r, g, b][i % 3])]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]));
}

// --- harness argv ----------------------------------------------------------------
function harnessArgs(harness, model, prompt, cwd, resume, extra = []) {
  switch (harness) {
    case 'claude':
      return [...(resume ? ['-c'] : []), '-p', prompt, '--model', model, '--dangerously-skip-permissions', '--output-format', 'stream-json', '--verbose', ...extra];
    case 'codex':
      return resume
        ? ['exec', 'resume', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-m', model, ...extra, resume, prompt]
        : ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-m', model, ...extra, prompt];
    case 'grok':
      return [...(resume ? ['-c'] : []), '-p', prompt, '-m', model, '--always-approve', '--cwd', cwd, ...extra];
    default: throw new Error(harness);
  }
}

const EDIT_TOOL = { claude: 'Edit tool', codex: 'apply_patch tool', grok: 'search_replace tool' };
const IMAGE_TOOL = { claude: 'Read tool', codex: 'view_image tool', grok: 'read_file tool' };
const SEARCH_TOOL = { claude: 'WebSearch tool', codex: 'web_search tool', grok: 'web_search tool' };

function scenario(kind, harness, cwd, n) {
  const f = (name) => path.join(cwd, name);
  switch (kind) {
    case 'edit':
      fs.writeFileSync(f('edit.txt'), `line one\nhello world ${n}\nline three\n`);
      return {
        turns: [`Use your ${EDIT_TOOL[harness]} (not a shell command) to change the word "world" to "asx" on line 2 of ${f('edit.txt')}. Change nothing else. Reply DONE.`],
        check: () => {
          const t = read(f('edit.txt'));
          return { ok: t === `line one\nhello asx ${n}\nline three\n`, detail: JSON.stringify(t) };
        },
      };
    case 'image': {
      // Random colour so a guess can't pass.
      const palette = [['red', [220, 20, 20], /red|crimson|scarlet/], ['green', [20, 180, 40], /green/], ['blue', [20, 40, 220], /blue/], ['yellow', [240, 220, 20], /yellow/], ['purple', [140, 30, 180], /purple|violet|magenta/]];
      const [name, rgb, re] = palette[parseInt(n.slice(0, 2), 16) % palette.length];
      pngSquare(f('image.png'), rgb);
      return {
        turns: [`Look at the image ${f('image.png')} with your ${IMAGE_TOOL[harness]}. It is a single solid colour. Write only the English name of that colour in lowercase into ${f('color.txt')}. Reply DONE.`],
        check: () => { const t = (read(f('color.txt')) || '').trim().toLowerCase(); return { ok: re.test(t), detail: `${JSON.stringify(t)} (want ${name})` }; },
      };
    }
    case 'webfetch':
      return {
        turns: [`Fetch the web page https://example.com (Claude: use WebFetch; otherwise any fetch tool or curl). Write the page's main heading text exactly into ${f('fetch.txt')}. Reply DONE.`],
        check: () => { const t = (read(f('fetch.txt')) || '').trim(); return { ok: /example domain/i.test(t), detail: JSON.stringify(t) }; },
      };
    case 'websearch':
      return {
        turns: [`Use your ${SEARCH_TOOL[harness]} (a real web search, not memory and not fetching a URL you already know) to find the latest Node.js LTS version number. Write only that version (for example 22.1.0) into ${f('web.txt')} and put the URL of one search result you used on a second line. Reply DONE.`],
        check: () => {
          const lines = (read(f('web.txt')) || '').trim().split('\n').map((l) => l.trim());
          return { ok: /^v?\d+\.\d+\.\d+$/.test(lines[0] || '') && /^https?:\/\//.test(lines[1] || ''), detail: JSON.stringify(lines) };
        },
      };
    case 'compact':
      return {
        turns: [
          `Create ${f('notes.txt')} with the single line ALPHA. Remember the code word KESTREL-${n}; you will add it to the file in a later step. Reply OK.`,
          '/compact',
          `As planned, append a line to ${f('notes.txt')} containing the code word from my first message. Reply DONE.`,
        ],
        check: () => {
          const lines = (read(f('notes.txt')) || '').trim().split('\n').map((l) => l.trim()).filter(Boolean);
          return { ok: lines[0] === 'ALPHA' && lines.some((l) => l.includes(`KESTREL-${n}`)), detail: JSON.stringify(lines) };
        },
      };
    case 'marathon': {
      const turns = [`We will do ten small steps on ${f('log.txt')}. Remember the code word OSPREY-${n}; you will add it in step 10. Step 1: create ${f('log.txt')} with the line S1. Reply OK.`];
      for (let i = 2; i <= 9; i++) turns.push(`Step ${i}: append the line S${i} to ${f('log.txt')} using a tool. Reply OK.`);
      turns.push(`Step 10: append a final line containing the code word from step 1. Then reply DONE.`);
      return {
        turns,
        check: () => {
          const lines = (read(f('log.txt')) || '').trim().split('\n').map((l) => l.trim()).filter(Boolean);
          const want = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9'];
          const ok = want.every((w, i) => lines[i] === w) && (lines[9] || '').includes(`OSPREY-${n}`) && lines.length === 10;
          return { ok, detail: JSON.stringify(lines) };
        },
      };
    }
    case 'restart':
      return {
        turns: [
          `Create ${f('r.txt')} with the line BEFORE. Remember the code word HERON-${n}; you will add it in the next step. Reply OK.`,
          { restartGateway: true },
          `Append a line AFTER-<the code word from my first message> to ${f('r.txt')}. Reply DONE.`,
        ],
        check: () => {
          const lines = (read(f('r.txt')) || '').trim().split('\n').map((l) => l.trim()).filter(Boolean);
          return { ok: lines[0] === 'BEFORE' && lines[1] === `AFTER-HERON-${n}`, detail: JSON.stringify(lines) };
        },
      };
    default: throw new Error(kind);
  }
}

function read(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } }

function run(command, args, env, cwd) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(command, args, { env: { ...env, NO_COLOR: '1' }, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, TURN_TIMEOUT_MS);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out, ms: Date.now() - t0 }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out: out + e.message, ms: Date.now() - t0 }); });
  });
}

async function restartGateway() {
  execFileSync('docker', ['restart', 'asx-vault'], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${GATEWAY}/healthz`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('gateway did not come back');
}

async function requestsSince(ts) {
  try {
    const rows = await (await fetch(`${GATEWAY}/api/stats/requests?limit=500`)).json();
    return rows.filter((r) => r.ts >= ts).reverse();
  } catch { return []; }
}

const results = [];
for (const harness of HARNESSES) {
  for (const backend of BACKENDS) {
    for (const kind of KINDS) {
      const id = `${harness}×${backend}:${kind}`;
      if (ONLY.length && !ONLY.includes(id)) continue;
      const { profile, model } = BACKEND[backend];
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `asx-feat-${harness}-`));
      const n = randomBytes(3).toString('hex');
      const sc = scenario(kind, harness, cwd, n);
      const t0 = Date.now();
      let sessionId;
      let last;
      let turnNo = 0;
      let failedTurn;
      for (const turn of sc.turns) {
        if (typeof turn === 'object' && turn.restartGateway) { await restartGateway(); continue; }
        const resume = turnNo === 0 ? undefined : harness === 'codex' ? sessionId : true;
        if (turnNo > 0 && harness === 'codex' && !sessionId) { failedTurn = turnNo; break; }
        const plan = await planHostAgentLaunch(profile, harness, harnessArgs(harness, model, turn, cwd, resume), { gatewayUrl: GATEWAY, cwd });
        last = await run(plan.command, plan.args, plan.env, cwd);
        if (harness === 'codex' && turnNo === 0) sessionId = last.out.replace(/\x1b\[[0-9;]*m/g, '').match(/session id:\s*([0-9a-f-]{36})/i)?.[1];
        plan.cleanup?.();
        turnNo++;
        if (last.code !== 0) { failedTurn = turnNo; break; }
      }
      const c = sc.check();
      const reqs = (await requestsSince(t0 - 500)).filter((r) => r.account === profile || r.source === harness);
      const errors = reqs.filter((r) => r.status === 'upstream_error' || r.status === 'error');
      const secs = Math.round((Date.now() - t0) / 1000);
      const row = {
        id, ok: c.ok, secs, detail: c.detail, exit: last?.code, failedTurn,
        errors: errors.map((r) => `${r.httpStatus} ${r.account}/${r.model}: ${(r.error || '').replace(/\s+/g, ' ').slice(0, 220)}`),
        tail: c.ok ? undefined : (last?.out || '').slice(-2000),
      };
      results.push(row);
      console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${id.padEnd(26)} ${String(secs).padStart(4)}s  ${c.detail.slice(0, 160)}`);
      for (const e of row.errors.slice(0, 3)) console.log(`      error ${e}`);
      if (!c.ok) console.log(`      exit=${last?.code}${failedTurn ? ` turn=${failedTurn}` : ''} ${(last?.out || '').slice(-600).replace(/\s+/g, ' ')}`);
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
}
const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} feature scenarios passed`);
if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
process.exit(pass === results.length ? 0 : 1);
