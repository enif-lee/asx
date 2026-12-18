import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';

const SECURITY_BIN = '/usr/bin/security';
const TIMEOUT_MS = 5_000;
const NOT_FOUND_RC = 44;
const STDIN_LINE_LIMIT = 4_096 - 64;
const FAILURE_COOLDOWN_MS = 60_000;

export class KeychainError extends Error {
  readonly code: 'unavailable' | 'timeout' | 'write_failed' | 'delete_failed';
  readonly exitCode?: number;

  constructor(
    code: 'unavailable' | 'timeout' | 'write_failed' | 'delete_failed',
    message: string,
    exitCode?: number,
  ) {
    super(message);
    this.name = 'KeychainError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

let keychainDisabledUntil = 0;

export function isMacOS(): boolean {
  return process.platform === 'darwin';
}

export function isKeychainBackedOff(): boolean {
  return Date.now() < keychainDisabledUntil;
}

export function resetKeychainBackoff(): void {
  keychainDisabledUntil = 0;
}

function recordKeychainFailure(): void {
  keychainDisabledUntil = Date.now() + FAILURE_COOLDOWN_MS;
}

export function defaultKeychainAccount(): string {
  const envUser = process.env.USER;
  if (envUser) return envUser;
  try {
    return os.userInfo().username || 'claude-code-user';
  } catch {
    return 'claude-code-user';
  }
}

/**
 * Mirrors Claude Code's keychain service name for a custom CLAUDE_CONFIG_DIR:
 * `Claude Code-credentials-<sha256(NFC(rawPath)).slice(0, 8)>`
 */
export function claudeKeychainService(configDir?: string | null): string {
  if (!configDir) return 'Claude Code-credentials';
  const normalized = configDir.normalize('NFC');
  const hash = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 8);
  return `Claude Code-credentials-${hash}`;
}

function quoteSecurity(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function readKeychainPassword(
  service: string,
  account = defaultKeychainAccount(),
  options: { respectBackoff?: boolean } = {},
): string | null {
  if (!isMacOS()) return null;
  if (options.respectBackoff !== false && isKeychainBackedOff()) {
    throw new KeychainError('unavailable', 'macOS Keychain backed off after recent failure');
  }

  try {
    const stdout = execFileSync(
      SECURITY_BIN,
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: TIMEOUT_MS,
      },
    );
    keychainDisabledUntil = 0;
    return stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  } catch (err: any) {
    if (err?.status === NOT_FOUND_RC) {
      keychainDisabledUntil = 0;
      return null;
    }
    recordKeychainFailure();
    if (err?.killed || err?.signal) {
      throw new KeychainError('timeout', `security find-generic-password timed out for ${service}`);
    }
    throw new KeychainError(
      'unavailable',
      `security find-generic-password failed (rc=${err?.status ?? '?'}): ${String(err?.stderr || '').trim()}`,
      err?.status,
    );
  }
}

export function writeKeychainPassword(
  service: string,
  secret: string,
  account = defaultKeychainAccount(),
): void {
  if (!isMacOS()) return;
  const hex = Buffer.from(secret, 'utf8').toString('hex');
  const command = `add-generic-password -U -a ${quoteSecurity(account)} -s ${quoteSecurity(service)} -X ${hex}\n`;

  try {
    if (Buffer.byteLength(command, 'utf8') <= STDIN_LINE_LIMIT) {
      execFileSync(SECURITY_BIN, ['-i'], {
        input: command,
        encoding: 'utf8',
        stdio: ['pipe', 'ignore', 'pipe'],
        timeout: TIMEOUT_MS,
      });
    } else {
      execFileSync(
        SECURITY_BIN,
        ['add-generic-password', '-U', '-a', account, '-s', service, '-X', hex],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'ignore', 'pipe'],
          timeout: TIMEOUT_MS,
        },
      );
    }
    keychainDisabledUntil = 0;
  } catch (err: any) {
    recordKeychainFailure();
    if (err?.killed || err?.signal) {
      throw new KeychainError('timeout', `security add-generic-password timed out for ${service}`);
    }
    throw new KeychainError(
      'write_failed',
      `security add-generic-password failed (rc=${err?.status ?? '?'}): ${String(err?.stderr || '').trim()}`,
      err?.status,
    );
  }
}

export function deleteKeychainPassword(
  service: string,
  account = defaultKeychainAccount(),
): boolean {
  if (!isMacOS()) return true;
  try {
    execFileSync(
      SECURITY_BIN,
      ['delete-generic-password', '-a', account, '-s', service],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: TIMEOUT_MS,
      },
    );
    return true;
  } catch (err: any) {
    if (err?.status === NOT_FOUND_RC) return true;
    recordKeychainFailure();
    return false;
  }
}
