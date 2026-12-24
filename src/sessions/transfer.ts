import fs from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import { sharesCodexSessions } from '../launcher/codex-sessions.js';
import { loadSettings } from '../store/settings.js';
import { runHarness, type LaunchMode } from '../launcher/run.js';
import { listLaunchCandidates } from '../launcher/select.js';
import { accountHarness, getAccount, normalizeProvider, type AccountRecord } from '../store/accounts.js';
import { getProfileDir } from '../store/paths.js';
import type { SessionRecord } from '../store/sqlite.js';
import { claudeMainTranscript, decodeClaudeSession, encodeClaudeSession } from './claude.js';
import { decodeCodexSession, encodeCodexSession } from './codex.js';
import { decodeGrokSession, encodeGrokSession, grokSessionDirForTranscript } from './grok.js';
import { renderHandoff } from './handoff.js';
import { eventSignature, type PortableSession } from './model.js';

type Codec = {
  decode: (filePath: string) => PortableSession;
  encode: (session: PortableSession, opts: { profileDir: string; cwd: string }) => { sessionId: string; filePath: string };
  resumeArgs: (sessionId: string) => string[];
};

/** Harnesses whose session files asx can read and write. Others receive a text handoff. */
const CODECS: Record<string, Codec> = {
  claude: { decode: decodeClaudeSession, encode: encodeClaudeSession, resumeArgs: (id) => ['--resume', id] },
  codex: { decode: decodeCodexSession, encode: encodeCodexSession, resumeArgs: (id) => ['resume', id] },
  // Grok sessions are indexed by their transcript file; the session itself is a directory
  grok: {
    decode: (p) => decodeGrokSession(p.endsWith('.jsonl') ? grokSessionDirForTranscript(p) : p),
    encode: encodeGrokSession,
    resumeArgs: (id) => ['--resume', id],
  },
};

/**
 * Harnesses whose session file another account of the same harness can resume as is (checked for
 * Claude Code including thinking blocks). The others get a converted copy, which carries no
 * account-bound reasoning records.
 */
const COPYABLE = new Set(['claude']);

function profileDirOf(account: AccountRecord): string {
  return account.profileDir ?? getProfileDir(account.provider, account.name);
}

/**
 * Copy a session file (and its sidecar directory) to the same place in another profile.
 * An existing copy is left alone: it may already hold turns made with that account.
 */
function copySessionFile(session: SessionRecord, target: AccountRecord): 'copied' | 'exists' | null {
  const source = getAccount(session.accountName);
  // Only between logged-in accounts: an API-key provider behind the same harness is another model vendor
  if (!source || source.kind === 'env_key' || target.kind === 'env_key') return null;
  const rel = path.relative(profileDirOf(source), session.filePath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const dest = path.join(profileDirOf(target), rel);
  if (fs.existsSync(dest)) return 'exists';
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  fs.copyFileSync(session.filePath, dest);
  const sidecar = session.filePath.replace(/\.jsonl$/, '');
  if (sidecar !== session.filePath && fs.existsSync(sidecar)) fs.cpSync(sidecar, dest.replace(/\.jsonl$/, ''), { recursive: true });
  return 'copied';
}

/** How each harness takes an initial prompt for an interactive session. */
const PROMPT_ARGS: Record<string, (text: string) => string[]> = {
  claude: (t) => [t],
  codex: (t) => [t],
  grok: (t) => [t],
  agy: (t) => ['--prompt-interactive', t],
  devin: (t) => ['--', t],
  pi: (t) => [t],
};

export const TRANSFER_HARNESSES = Object.keys(PROMPT_ARGS);

/** Whether a harness receives a converted session file (true) or the history as its first prompt. */
export function convertsNatively(harness: string): boolean {
  return harness in CODECS;
}

export function sessionHarness(session: Pick<SessionRecord, 'accountName' | 'provider'>): string {
  const account = getAccount(session.accountName);
  return account ? accountHarness(account) : normalizeProvider(session.provider);
}

/**
 * Accounts a session can be resumed with, grouped by harness: the session's own harness first
 * (own account first), then the other harnesses that have a launchable account.
 */
export function transferTargets(
  session: Pick<SessionRecord, 'accountName' | 'provider'>,
  candidates = listLaunchCandidates(),
): { harness: string; accounts: string[] }[] {
  const own = sessionHarness(session);
  if (own === 'codex' || session.accountName.startsWith('system:')) {
    const accounts = [session.accountName];
    if (session.accountName === 'system:codex') {
      const settings = loadSettings();
      for (const { account } of candidates) if (sharesCodexSessions(account, settings)) accounts.push(account.name);
    }
    return [{ harness: own, accounts }];
  }
  const out: { harness: string; accounts: string[] }[] = [];
  for (const harness of [own, ...TRANSFER_HARNESSES.filter((h) => h !== own)]) {
    let accounts = candidates.filter((c) => accountHarness(c.account) === harness).map((c) => c.account.name);
    if (harness === own) accounts = [session.accountName, ...accounts.filter((n) => n !== session.accountName)];
    if (accounts.length > 0) out.push({ harness, accounts });
  }
  return out;
}

export interface ResumePlan {
  harness: string;
  accountName: string;
  args: string[];
  cwd: string;
  /** What was done to get here, for the user. */
  note?: string;
}

/**
 * Decide how to continue a session with an account. Its own account resumes it natively.
 * Private Codex threads stay in their own profile. Shared Codex threads
 * use the original UUID and the default store, without conversion.
 * Another account of a COPYABLE harness gets the session file copied under the same session id.
 * Any other account gets a converted copy under a new session id; when the target harness has no
 * codec, or the written file does not read back identically, the history is handed over as the
 * first prompt of a new session instead. The original session is never modified.
 */
export function planResume(indexed: SessionRecord, targetAccountName?: string): ResumePlan {
  // Rows indexed before the indexer recorded the main transcript may point at a subagent file
  const session = indexed.provider === 'claude' ? { ...indexed, filePath: claudeMainTranscript(indexed.filePath) } : indexed;
  const sourceHarness = sessionHarness(session);
  const system = session.accountName.startsWith('system:');
  if (system && !loadSettings().systemSessions) throw new Error('System session search is disabled');
  if (system && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(session.sessionId)) throw new Error('Invalid system session ID');
  if (targetAccountName && targetAccountName !== session.accountName && (system || sourceHarness === 'codex')) {
    const target = getAccount(targetAccountName);
    if (session.accountName !== 'system:codex' || !target || target.disabled || !sharesCodexSessions(target)) {
      throw new Error('Only default-home Codex sessions can be resumed by a shared Codex account');
    }
    return { harness: 'codex', accountName: target.name, args: ['resume', session.sessionId],
      cwd: session.cwd && fs.existsSync(session.cwd) ? fs.realpathSync(session.cwd) : process.cwd() };
  }
  if (system && (sourceHarness === 'agy' || sourceHarness === 'gemini')) {
    return { harness: sourceHarness, accountName: session.accountName, args: ['--resume', session.sessionId], cwd: process.cwd() };
  }
  const sourceCodec = CODECS[sourceHarness];
  if (!sourceCodec) throw new Error(`Session resume is not supported for provider "${session.provider}"`);
  const sessionCwd = session.cwd && fs.existsSync(session.cwd) ? fs.realpathSync(session.cwd) : process.cwd();

  if (!targetAccountName || targetAccountName === session.accountName) {
    return { harness: sourceHarness, accountName: session.accountName, args: sourceCodec.resumeArgs(session.sessionId), cwd: sessionCwd };
  }

  const target = getAccount(targetAccountName);
  if (!target) throw new Error(`Account "${targetAccountName}" not found. Run: asx list`);
  const targetHarness = accountHarness(target);
  const promptArgs = PROMPT_ARGS[targetHarness];
  if (!promptArgs) throw new Error(`Sessions cannot be moved to "${targetHarness}"`);

  if (targetHarness === sourceHarness && COPYABLE.has(sourceHarness)) {
    const copied = copySessionFile(session, target);
    if (copied) {
      return {
        harness: targetHarness,
        accountName: target.name,
        args: sourceCodec.resumeArgs(session.sessionId),
        cwd: sessionCwd,
        note:
          copied === 'copied'
            ? `Copied the session to ${targetHarness}/${target.name}; the two accounts now continue it separately`
            : `${targetHarness}/${target.name} already has a copy of this session; resuming that copy`,
      };
    }
  }

  const portable = sourceCodec.decode(session.filePath);
  if (portable.events.length === 0) throw new Error('Session has no conversation to carry over');
  const cwd = portable.cwd && fs.existsSync(portable.cwd) ? fs.realpathSync(portable.cwd) : sessionCwd;
  const summary = `${portable.events.length} entries${portable.dropped ? `, ${portable.dropped} reasoning/internal records left behind` : ''}`;

  const targetCodec = CODECS[targetHarness];
  if (targetCodec) {
    const profileDir = profileDirOf(target);
    let written: { sessionId: string; filePath: string } | null = null;
    try {
      written = targetCodec.encode(portable, { profileDir, cwd });
      if (eventSignature(targetCodec.decode(written.filePath).events) !== eventSignature(portable.events)) {
        throw new Error('converted session did not read back identically');
      }
      return {
        harness: targetHarness,
        accountName: target.name,
        args: targetCodec.resumeArgs(written.sessionId),
        cwd,
        note: `Converted ${sourceHarness} session to ${targetHarness}/${target.name} as ${written.sessionId} (${summary})`,
      };
    } catch (err: any) {
      if (written) fs.rmSync(written.filePath, { recursive: true, force: true });
      return {
        harness: targetHarness,
        accountName: target.name,
        args: promptArgs(renderHandoff(portable)),
        cwd,
        note: `Native conversion failed (${err?.message ?? err}); handing the transcript over as the first prompt (${summary})`,
      };
    }
  }

  return {
    harness: targetHarness,
    accountName: target.name,
    args: promptArgs(renderHandoff(portable)),
    cwd,
    note: `${targetHarness} takes no imported session files; handing the transcript over as the first prompt (${summary})`,
  };
}

/**
 * Delete a session's files from its account's profile: the transcript and what belongs to it
 * (Claude's sidecar directory, Grok's store and transcript directories). Copies or converted
 * versions in other accounts are separate sessions and stay.
 */
export function deleteSession(session: SessionRecord): void {
  if (session.accountName.startsWith('system:') || session.filePath.endsWith('.sqlite')) {
    throw new Error('Delete this session in the original CLI');
  }
  const account = getAccount(session.accountName);
  if (!account) throw new Error(`Account "${session.accountName}" not found`);
  const harness = accountHarness(account);
  let targets: string[];
  if (harness === 'claude') {
    const main = claudeMainTranscript(session.filePath);
    targets = [main, main.replace(/\.jsonl$/, '')];
  } else if (harness === 'codex') {
    targets = [session.filePath];
  } else if (harness === 'grok') {
    targets = [grokSessionDirForTranscript(session.filePath), path.dirname(session.filePath)];
  } else {
    throw new Error(`Sessions of "${harness}" cannot be deleted here`);
  }
  const profile = profileDirOf(account) + path.sep;
  for (const target of targets) {
    // Never reach outside the account's own profile, whatever the index says
    if (!path.resolve(target).startsWith(profile) || !target.includes(session.sessionId)) {
      throw new Error(`Refusing to delete outside the session: ${target}`);
    }
  }
  for (const target of targets) fs.rmSync(target, { recursive: true, force: true });
}

export async function resumeSession(session: SessionRecord, targetAccountName?: string, mode: LaunchMode = 'default'): Promise<number> {
  const plan = planResume(session, targetAccountName);
  if (plan.note) console.log(chalk.dim(plan.note));
  // Profile rows always refer to the private store, even after opting into sharing.
  const isolatedSession = plan.harness === 'codex' && session.accountName !== 'system:codex';
  return runHarness(plan.harness, plan.accountName, plan.args, { cwd: plan.cwd, mode, isolatedSession });
}
