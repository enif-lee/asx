import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';

const SERVICE_PREFIX = 'Claude Code-credentials';
const SECURITY_BIN = '/usr/bin/security';
const KEYCHAIN_TIMEOUT_MS = 5_000;
const NOT_FOUND_EXIT_CODE = 44;
const SECURITY_STDIN_LINE_LIMIT = 4_096 - 64;

export type ClaudeKeychainErrorCode =
  | 'unavailable'
  | 'timeout'
  | 'not_found'
  | 'write_failed'
  | 'delete_failed';

export class ClaudeKeychainError extends Error {
  readonly code: ClaudeKeychainErrorCode;
  readonly exitCode?: number;
  readonly stderr?: string;

  constructor(code: ClaudeKeychainErrorCode, message: string, options: { exitCode?: number; stderr?: string } = {}) {
    super(message);
    this.name = 'ClaudeKeychainError';
    this.code = code;
    this.exitCode = options.exitCode;
    this.stderr = options.stderr;
  }
}

function keychainAccountName(): string {
  // Mirror Claude Code's Keychain account-name resolution. A bare "user"
  // fallback would address a different item on headless/launchd hosts.
  const user = process.env.USER;
  if (user) return user;
  try {
    return os.userInfo().username || 'claude-code-user';
  } catch {
    return 'claude-code-user';
  }
}

/**
 * Derive Claude Code's profile-specific Keychain service name.
 *
 * Claude hashes the *raw exported config-directory string*, Unicode NFC
 * normalized, without resolving symlinks or normalizing trailing separators.
 * Preserve those lexical differences here so asx addresses the same item.
 */
export function getClaudeKeychainService(configDir?: string | null): string {
  if (!configDir) return SERVICE_PREFIX;
  const normalized = configDir.normalize('NFC');
  const hash = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 8);
  return `${SERVICE_PREFIX}-${hash}`;
}

/** Attribute-only lookup; never decrypts or prompts for the item's secret. */
export function claudeKeychainItemExists(service: string): boolean {
  try {
    execFileSync(SECURITY_BIN, [
      'find-generic-password',
      '-a', keychainAccountName(),
      '-s', service,
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: KEYCHAIN_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

export function readClaudeKeychainCredential(service: string): string | null {
  let stdout: string;
  try {
    stdout = execFileSync(SECURITY_BIN, [
      'find-generic-password',
      '-s', service,
      '-a', keychainAccountName(),
      '-w',
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: KEYCHAIN_TIMEOUT_MS,
    });
  } catch (e: any) {
    if (e?.killed || e?.signal) {
      throw new ClaudeKeychainError('timeout', `Timed out reading macOS Keychain item ${service}.`);
    }
    if (e?.status === NOT_FOUND_EXIT_CODE) return null;
    throw new ClaudeKeychainError(
      'unavailable',
      `Could not read macOS Keychain item ${service} (security exited ${e?.status ?? 'unknown'}): ${String(e?.stderr || '').trim()}`,
      { exitCode: e?.status, stderr: String(e?.stderr || '') },
    );
  }
  // `security -w` emits exactly one trailing newline.
  const value = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  return value || null;
}

function quoteSecurityInput(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function writeClaudeKeychainCredential(service: string, raw: string): void {
  const account = keychainAccountName();
  const command = [
    'add-generic-password',
    '-U',
    '-a', quoteSecurityInput(account),
    '-s', quoteSecurityInput(service),
    '-X', Buffer.from(raw, 'utf8').toString('hex'),
    '',
  ].join(' ');

  try {
    // Keep the secret out of argv. `security -i` reads one command line from
    // stdin; `-X` receives the UTF-8 bytes as hex, avoiding quoting issues.
    if (Buffer.byteLength(command, 'utf8') <= SECURITY_STDIN_LINE_LIMIT) {
      execFileSync(SECURITY_BIN, ['-i'], {
        input: command,
        encoding: 'utf8',
        stdio: ['pipe', 'ignore', 'pipe'],
        timeout: KEYCHAIN_TIMEOUT_MS,
      });
      return;
    }

    // Large credentials would overflow security's 4 KiB interactive line
    // buffer. Hex in argv is the recoverable fallback; truncation is not.
    execFileSync(SECURITY_BIN, [
      'add-generic-password', '-U',
      '-a', account,
      '-s', service,
      '-X', Buffer.from(raw, 'utf8').toString('hex'),
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: KEYCHAIN_TIMEOUT_MS,
    });
  } catch (e: any) {
    if (e?.killed || e?.signal) {
      throw new ClaudeKeychainError('timeout', `Timed out writing macOS Keychain item ${service}.`);
    }
    throw new ClaudeKeychainError(
      'write_failed',
      `Could not write macOS Keychain item ${service} (security exited ${e?.status ?? 'unknown'}): ${String(e?.stderr || '').trim()}`,
      { exitCode: e?.status, stderr: String(e?.stderr || '') },
    );
  }
}

export function deleteClaudeKeychainCredential(service: string): void {
  try {
    execFileSync(SECURITY_BIN, [
      'delete-generic-password',
      '-s', service,
      '-a', keychainAccountName(),
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: KEYCHAIN_TIMEOUT_MS,
    });
  } catch (e: any) {
    // rc 44 means the item is already absent; that is success for cleanup.
    if (e?.status === NOT_FOUND_EXIT_CODE) return;
    if (e?.killed || e?.signal) {
      throw new ClaudeKeychainError('timeout', `Timed out deleting macOS Keychain item ${service}.`);
    }
    throw new ClaudeKeychainError(
      'delete_failed',
      `Could not delete macOS Keychain item ${service} (security exited ${e?.status ?? 'unknown'}): ${String(e?.stderr || '').trim()}`,
      { exitCode: e?.status, stderr: String(e?.stderr || '') },
    );
  }
}

export function isClaudeKeychainError(e: unknown): e is ClaudeKeychainError {
  return e instanceof ClaudeKeychainError;
}
