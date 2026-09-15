import { describe, expect, it } from 'vitest';
import { vaultUsernameForAccount } from './users.js';

describe('vaultUsernameForAccount', () => {
  it('uses the full account name so providers do not share /home/personal', () => {
    expect(vaultUsernameForAccount('personal.cursor')).toBe('personal.cursor');
    expect(vaultUsernameForAccount('personal.codex')).toBe('personal.codex');
    expect(vaultUsernameForAccount('personal.cursor')).not.toBe(
      vaultUsernameForAccount('personal.codex'),
    );
  });

  it('does not collide with the image node user or other reserved names', () => {
    expect(vaultUsernameForAccount('node')).toBe('asx_node');
    expect(vaultUsernameForAccount('root')).toBe('asx_root');
    expect(vaultUsernameForAccount('nobody')).toBe('asx_nobody');
  });

  it('sanitizes and keeps Linux-safe names', () => {
    expect(vaultUsernameForAccount('Work Cursor!')).toBe('work_cursor');
    expect(vaultUsernameForAccount('9lives.claude')).toBe('u_9lives.claude');
  });
});
