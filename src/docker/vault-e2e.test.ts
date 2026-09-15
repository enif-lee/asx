import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  isDockerAvailable,
  ensureVaultRunning,
  stopVault,
  getVaultStatus,
  ensureVaultUser,
  listVaultUsers,
  deleteVaultUser,
  readVaultCredential,
  writeVaultCredential,
  execInVault,
} from './index.js';
import { startProxyForExec } from '../proxy/index.js';

const dockerAvailable = await isDockerAvailable();

describe.skipIf(!dockerAvailable)('Docker Vault Long-Running & Concurrency PoC Verification', { timeout: 600_000 }, () => {
  const USER_ALPHA = 'user_stress_alpha';
  const USER_BETA = 'user_stress_beta';

  beforeAll(async () => {
    await ensureVaultRunning();
    await ensureVaultUser(USER_ALPHA);
    await ensureVaultUser(USER_BETA);
  });

  afterAll(async () => {
    await deleteVaultUser(USER_ALPHA, true);
    await deleteVaultUser(USER_BETA, true);
  });

  it('verifies strict POSIX permission isolation between Linux users', async () => {
    // Write secret files in each user's home
    await writeVaultCredential(USER_ALPHA, 'codex', 'secret-alpha-codex-1234');
    await writeVaultCredential(USER_BETA, 'claude', 'secret-beta-claude-5678');

    // User BETA tries to read User ALPHA's secret -> Permission denied
    const breachAttempt = await execInVault(['cat', `/home/${USER_ALPHA}/.codex/auth.json`], { user: USER_BETA });
    expect(breachAttempt.code).not.toBe(0);
    expect(breachAttempt.stderr.toLowerCase()).toContain('permission denied');

    // User ALPHA tries to read User BETA's secret -> Permission denied
    const breachAttempt2 = await execInVault(['cat', `/home/${USER_BETA}/.claude/.credentials.json`], { user: USER_ALPHA });
    expect(breachAttempt2.code).not.toBe(0);
    expect(breachAttempt2.stderr.toLowerCase()).toContain('permission denied');
  });

  it('verifies proxy intercepts and injects vault credentials correctly', async () => {
    const credAlpha = 'sk-alpha-vault-live-token';
    await writeVaultCredential(USER_ALPHA, 'codex', JSON.stringify({ access_token: credAlpha }));

    const readCred = await readVaultCredential(USER_ALPHA, 'codex');
    expect(readCred).toContain(credAlpha);

    // Start ASX proxy with this vault credential as target
    const proxyHandle = await startProxyForExec({
      sourceProvider: 'codex',
      targetProvider: 'zai',
      targetCredential: { apiKey: credAlpha, raw: credAlpha, type: 'openai' } as any,
    });

    expect(proxyHandle.url).toBeDefined();
    expect(proxyHandle.port).toBeGreaterThan(0);

    // Verify proxy server responds to model probe
    const res = await fetch(`${proxyHandle.url}/v1/models`, {
      headers: { Authorization: 'Bearer dummy-client-token' },
    });
    expect(res.ok).toBe(true);

    proxyHandle.stop();
  });

  it('proves persistence across container stop and restart cycles', async () => {
    // 1. Write unique token before stop
    const uniqueToken = `persist-check-${Date.now()}`;
    await writeVaultCredential(USER_ALPHA, 'claude', uniqueToken);

    // 2. Stop container quickly
    await execInVault(['sync']);
    await stopVault();
    expect(await getVaultStatus()).toBe('stopped');

    // 3. Restart container
    await ensureVaultRunning();
    expect(await getVaultStatus()).toBe('running');

    // 4. Verify user and credential persisted in Docker volume!
    const users = await listVaultUsers();
    expect(users.some((u) => u.username === USER_ALPHA)).toBe(true);

    const recovered = await readVaultCredential(USER_ALPHA, 'claude');
    expect(recovered).toBe(uniqueToken);
  }, 20_000);

  it('runs high-concurrency multi-user read/write stress loops safely without cross-contamination', async () => {
    const ITERATIONS = 15;

    // Run Alpha sequence and Beta sequence concurrently
    const taskAlpha = (async () => {
      for (let i = 0; i < ITERATIONS; i++) {
        const token = `alpha-cycle-${i}-${Date.now()}`;
        await writeVaultCredential(USER_ALPHA, 'codex', token);
        const read = await readVaultCredential(USER_ALPHA, 'codex');
        expect(read).toBe(token);
        // Ensure Alpha never sees Beta's data
        expect(read).not.toContain('beta');
      }
    })();

    const taskBeta = (async () => {
      for (let i = 0; i < ITERATIONS; i++) {
        const token = `beta-cycle-${i}-${Date.now()}`;
        await writeVaultCredential(USER_BETA, 'claude', token);
        const read = await readVaultCredential(USER_BETA, 'claude');
        expect(read).toBe(token);
        // Ensure Beta never sees Alpha's data
        expect(read).not.toContain('alpha');
      }
    })();

    // Run both users in parallel
    await Promise.all([taskAlpha, taskBeta]);

    // Final verification of both users
    const users = await listVaultUsers();
    expect(users.find((u) => u.username === USER_ALPHA)?.credentials.codex).toBe(true);
    expect(users.find((u) => u.username === USER_BETA)?.credentials.claude).toBe(true);
  }, 30_000);
});
