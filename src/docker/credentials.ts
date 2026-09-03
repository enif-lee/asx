import { execInVault } from './container.js';

export function getProviderCredPath(username: string, provider: string): string {
  const norm = provider.toLowerCase();
  switch (norm) {
    case 'claude':
      return `/home/${username}/.claude.json`;
    case 'codex':
      return `/home/${username}/.codex/auth.json`;
    case 'agy':
    case 'gemini':
      return `/home/${username}/.gemini/oauth_creds.json`;
    case 'grok':
      return `/home/${username}/.grok/credentials.json`;
    case 'cursor':
      return `/home/${username}/.cursor/auth.json`;
    default:
      return `/home/${username}/.${norm}/credentials.json`;
  }
}

export async function readVaultCredential(username: string, provider: string): Promise<string | null> {
  const filePath = getProviderCredPath(username, provider);
  const res = await execInVault(['cat', filePath], { user: username });
  if (res.code === 0 && res.stdout.trim().length > 0) {
    return res.stdout.trim();
  }

  // Check fallback paths for Claude
  if (provider.toLowerCase() === 'claude') {
    const fallbackPath = `/home/${username}/.claude/credentials.json`;
    const fRes = await execInVault(['cat', fallbackPath], { user: username });
    if (fRes.code === 0 && fRes.stdout.trim().length > 0) {
      return fRes.stdout.trim();
    }
  }

  return null;
}

export async function writeVaultCredential(
  username: string,
  provider: string,
  content: string
): Promise<void> {
  const filePath = getProviderCredPath(username, provider);
  const dir = filePath.substring(0, filePath.lastIndexOf('/'));

  // Ensure directory exists with user ownership
  await execInVault(['mkdir', '-p', dir], { user: username });

  // Write content via base64 to avoid escaping issues
  const b64 = Buffer.from(content).toString('base64');
  const script = `echo "${b64}" | base64 -d > "${filePath}" && chmod 600 "${filePath}" && chown ${username}:${username} "${filePath}"`;

  const res = await execInVault(['bash', '-c', script]);
  if (res.code !== 0) {
    throw new Error(`Failed to write vault credential for ${provider} under ${username}: ${res.stderr || res.stdout}`);
  }
}
