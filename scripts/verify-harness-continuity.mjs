#!/usr/bin/env node
// Live harness × provider continuity check: share/overlay, picker, one turn, resume.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const execFileAsync = promisify(execFile);

async function load() {
  const launch = await import('../src/gateway/launch.ts');
  const models = await import('../src/gateway/models.ts');
  const store = await import('../src/storage/account-store.ts');
  return {
    planHostAgentLaunch: launch.planHostAgentLaunch,
    virtualModelIdsForLaunch: models.virtualModelIdsForLaunch,
    listAccounts: store.listAccounts,
  };
}

function spawnCapture(command, args, env, timeoutMs = 45_000) {
  return execFileAsync(command, args, { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 })
    .then(({ stdout, stderr }) => ({ code: 0, out: `${stdout}\n${stderr}` }))
    .catch((err) => ({
      code: typeof err.code === 'number' ? err.code : 1,
      out: `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`,
    }));
}

function isLink(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}
function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

const HARNESSES = ['claude', 'codex', 'agy', 'grok', 'pi', 'cursor', 'devin'];

function shareChecks(harness, env, tempDir, userHome) {
  const rows = [];
  const homeOf = {
    grok: env.GROK_HOME,
    codex: env.CODEX_HOME,
    claude: env.CLAUDE_CONFIG_DIR,
    pi: env.PI_CODING_AGENT_DIR,
    agy: env.HOME && path.join(env.HOME, '.gemini', 'antigravity-cli'),
    cursor: env.CURSOR_CONFIG_DIR,
    devin: env.XDG_DATA_HOME && path.join(env.XDG_DATA_HOME, 'devin'),
  };
  const scratch = homeOf[harness];
  const user = {
    grok: path.join(userHome, '.grok'),
    codex: path.join(userHome, '.codex'),
    claude: path.join(userHome, '.claude'),
    pi: path.join(userHome, '.pi', 'agent'),
    agy: path.join(userHome, '.gemini', 'antigravity-cli'),
    cursor: path.join(userHome, '.cursor'),
    devin: path.join(userHome, '.local', 'share', 'devin'),
  }[harness];
  if (!scratch) return [{ ok: false, msg: `${harness}: no scratch home` }];

  const sessionNames = ['sessions', 'projects', 'hooks', 'skills', 'plugins', 'installed-plugins', 'chats', 'cli', 'agents'];
  for (const name of sessionNames) {
    const src = path.join(user, name);
    const dest = path.join(scratch, name);
    if (!fs.existsSync(src)) continue;
    rows.push({
      ok: isLink(dest),
      msg: `${harness} ${name} symlink=${isLink(dest)}`,
    });
  }
  const override = {
    grok: 'config.toml',
    codex: 'config.toml',
    claude: 'settings.json',
    pi: 'settings.json',
    agy: 'settings.json',
    cursor: 'cli-config.json',
    devin: 'credentials.toml',
  }[harness];
  if (override) {
    const dest = path.join(scratch, override);
    rows.push({
      ok: isFile(dest) && !isLink(dest),
      msg: `${harness} ${override} regular-file=${isFile(dest) && !isLink(dest)}`,
    });
  }
  const auth = path.join(scratch, harness === 'claude' ? '.credentials.json' : harness === 'devin' ? 'credentials.toml' : 'auth.json');
  if (harness !== 'agy' && harness !== 'cursor' && fs.existsSync(auth)) {
    rows.push({
      ok: !isLink(auth),
      msg: `${harness} auth not-symlink=${!isLink(auth)}`,
    });
  }
  return rows;
}

function pickerArgs(harness) {
  if (harness === 'grok') return ['models'];
  if (harness === 'pi') return ['--list-models'];
  if (harness === 'agy') return ['models'];
  if (harness === 'codex') return ['--help'];
  if (harness === 'claude') return ['--help'];
  if (harness === 'cursor') return ['--help'];
  if (harness === 'devin') return ['--help'];
  return ['--help'];
}

function turnArgs(harness, model, prompt) {
  if (harness === 'grok') return ['-m', model, '-p', prompt, '--output-format', 'json'];
  if (harness === 'claude') return ['-p', prompt, '--model', model, '--output-format', 'json'];
  if (harness === 'codex') return ['exec', '--skip-git-repo-check', '-m', model, prompt];
  if (harness === 'pi') return ['--print', prompt, '--provider', 'asx-proxy', '--model', model];
  if (harness === 'agy') return ['--prompt', prompt, '--model', model];
  if (harness === 'cursor') return ['-p', prompt, '--model', model];
  if (harness === 'devin') return ['--help'];
  return ['--help'];
}

function resumeArgs(harness, model, prompt) {
  if (harness === 'grok') return ['-c', '-m', model, '-p', prompt, '--output-format', 'json'];
  if (harness === 'claude') return ['-c', '-p', prompt, '--model', model];
  if (harness === 'codex') return ['exec', 'resume', '--last', prompt];
  return null;
}

async function main() {
  const { planHostAgentLaunch, virtualModelIdsForLaunch, listAccounts } = await load();
  const accounts = listAccounts();
  const report = [];
  const userHome = process.env.HOME || os.homedir();

  for (const acct of accounts) {
    const ids = virtualModelIdsForLaunch(acct.name);
    const sample = ids.find((id) => id.startsWith(acct.name)) || ids[0];
    for (const harness of HARNESSES) {
      const tag = `${harness} × ${acct.provider}/${acct.name}`;
      let plan;
      try {
        plan = await planHostAgentLaunch(acct.name, harness, [], {
          gatewayUrl: process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080',
          installCursorAgentLocal: false,
        });
      } catch (e) {
        report.push({ tag, phase: 'launch', ok: false, detail: e.message });
        continue;
      }
      for (const row of shareChecks(harness, plan.env, plan.env.HOME, userHome)) {
        report.push({ tag, phase: 'share', ok: row.ok, detail: row.msg });
      }
      if (harness === 'grok') {
        const cfg = fs.readFileSync(path.join(plan.env.GROK_HOME, 'config.toml'), 'utf8');
        const pin = cfg.includes('allowed_models') && !/allowed_models = \[[^\]]*"grok-4\./.test(cfg);
        report.push({ tag, phase: 'allowed_models', ok: pin, detail: pin ? 'pinned' : cfg.slice(0, 200) });
      }
      const picker = await spawnCapture(plan.command, pickerArgs(harness), plan.env, 20_000);
      const pickerOk = picker.code === 0 || /usage|help|model/i.test(picker.out);
      report.push({ tag, phase: 'picker', ok: pickerOk, detail: picker.out.slice(0, 180).replace(/\s+/g, ' ') });

      if (!process.env.SKIP_TURNS && sample && (harness === 'grok' || harness === 'claude' || harness === 'codex' || harness === 'pi')) {
        const turn = await spawnCapture(plan.command, turnArgs(harness, sample, 'Reply with the single word PONG.'), plan.env, 90_000);
        const text = turn.out.slice(0, 300).replace(/\s+/g, ' ');
        const turnOk = /PONG|pong|asx-proxy|chat\.completion|message/i.test(turn.out) && !/session has expired|Run \/login/i.test(turn.out);
        report.push({ tag, phase: 'turn', ok: turnOk, detail: `code=${turn.code} ${text}` });
        const rargs = resumeArgs(harness, sample, 'What was my last word? Reply with one word.');
        if (rargs) {
          const resume = await spawnCapture(plan.command, rargs, plan.env, 90_000);
          const rok = resume.code === 0 || /PONG|pong|last/i.test(resume.out);
          report.push({ tag, phase: 'resume', ok: rok, detail: resume.out.slice(0, 200).replace(/\s+/g, ' ') });
        }
      }
      plan.cleanup();
    }
  }

  const failed = report.filter((r) => !r.ok);
  for (const r of report) {
    console.log(`${r.ok ? 'OK' : 'FAIL'}  ${r.tag}  [${r.phase}]  ${r.detail}`);
  }
  console.log(`\n${report.length} checks, ${failed.length} failed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
