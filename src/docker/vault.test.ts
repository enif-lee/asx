import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  isDockerAvailable,
  getVaultStatus,
  ensureVaultRunning,
  execInVault,
  ensureVaultUser,
  listVaultUsers,
  deleteVaultUser,
  readVaultCredential,
  writeVaultCredential,
} from './index.js';

const dockerAvailable = await isDockerAvailable();

describe.skipIf(!dockerAvailable)('Docker Credential Vault (Live Container)', { timeout: 600_000 }, () => {
  const TEST_USER_1 = 'test_user_enif';
  const TEST_USER_2 = 'test_user_work';

  beforeAll(async () => {
    await ensureVaultRunning();
  });

  afterAll(async () => {
    // Clean up test users
    await deleteVaultUser(TEST_USER_1, true);
    await deleteVaultUser(TEST_USER_2, true);
  });

  it('detects docker availability and running status', async () => {
    const available = await isDockerAvailable();
    expect(available).toBe(true);

    const status = await getVaultStatus();
    expect(status).toBe('running');
  });

  it('creates isolated linux users with separate home directories', async () => {
    const u1 = await ensureVaultUser(TEST_USER_1);
    expect(u1.username).toBe(TEST_USER_1);
    expect(u1.homeDir).toBe(`/home/${TEST_USER_1}`);
    expect(u1.uid).toBeGreaterThanOrEqual(1000);

    const u2 = await ensureVaultUser(TEST_USER_2);
    expect(u2.username).toBe(TEST_USER_2);
    expect(u2.homeDir).toBe(`/home/${TEST_USER_2}`);
    expect(u2.uid).not.toBe(u1.uid); // distinct UIDs
  });

  it('writes and reads credentials isolated per user', async () => {
    const cred1 = JSON.stringify({ access_token: 'token-for-user1', account: 'enif@example.com' });
    const cred2 = JSON.stringify({ access_token: 'token-for-user2', account: 'work@company.com' });

    // Write to codex for user1 and user2
    await writeVaultCredential(TEST_USER_1, 'codex', cred1);
    await writeVaultCredential(TEST_USER_2, 'codex', cred2);

    // Read back and verify complete isolation
    const read1 = await readVaultCredential(TEST_USER_1, 'codex');
    const read2 = await readVaultCredential(TEST_USER_2, 'codex');

    expect(read1).toBe(cred1);
    expect(read2).toBe(cred2);
    expect(read1).not.toBe(read2);
  });

  it('writes and reads Claude credentials under user home', async () => {
    const claudeCred = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-test-token-123' } });
    await writeVaultCredential(TEST_USER_1, 'claude', claudeCred);

    const read = await readVaultCredential(TEST_USER_1, 'claude');
    expect(read).toBe(claudeCred);
  });

  it('lists vault users and detects credential presence', async () => {
    const users = await listVaultUsers();
    const found1 = users.find((u) => u.username === TEST_USER_1);
    const found2 = users.find((u) => u.username === TEST_USER_2);

    expect(found1).toBeDefined();
    expect(found1?.credentials.codex).toBe(true);
    expect(found1?.credentials.claude).toBe(true);

    expect(found2).toBeDefined();
    expect(found2?.credentials.codex).toBe(true);
    expect(found2?.credentials.claude).toBe(false); // only user1 had claude written
  });

  it('executes commands under specific user identity with correct UID', async () => {
    const res1 = await execInVault(['whoami'], { user: TEST_USER_1 });
    expect(res1.stdout.trim()).toBe(TEST_USER_1);

    const res2 = await execInVault(['whoami'], { user: TEST_USER_2 });
    expect(res2.stdout.trim()).toBe(TEST_USER_2);
  });
});

describe.skipIf(!dockerAvailable)('vault user reprovisioning (image-recreate durability)', () => {
  it('reprovisionVaultUsers is idempotent and keeps account users present', async () => {
    const { reprovisionVaultUsers } = await import('./users.js');
    const { listAccounts } = await import('../storage/account-store.js');
    const fixed = await reprovisionVaultUsers();
    expect(Array.isArray(fixed)).toBe(true);
    const expected = new Set(
      listAccounts()
        .filter((a) => a.profileType === 'vault' && a.vaultUser)
        .map((a) => a.vaultUser as string),
    );
    for (const u of expected) {
      const check = await execInVault(['id', '-u', u]);
      expect(check.code, `vault user ${u} exists`).toBe(0);
    }
  });
});
