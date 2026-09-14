# Claude credential storage and safety model

## Storage layout (vault-only)

The Docker vault container is the single source of truth. asx never reads the
host secure store, the macOS Keychain, host `~/.claude` files, or host env vars.

- Container credential: `/home/<user>/.claude/.credentials.json`
  (fallback `/home/<user>/.claude.json` for long-lived-token captures).
- Shape: `{ claudeAiOauth: { accessToken, refreshToken, expiresAt, rateLimitTier, subscriptionType } }`,
  or `{ type: 'claude-code-oauth-token', token }` for `--long-lived` setup tokens.
- Login (`asx login claude [--long-lived]`) runs inside the container; the
  credential never lands on the host.

## Usage and refresh

- Usage reads `GET https://api.anthropic.com/api/oauth/usage` with the vault
  credential's access token (with a `claude-code/*` User-Agent to avoid the
  generic 429 bucket).
- A 401/403 means the token is expired/invalid — asx never falls back to stale
  local data. Setup tokens (`claude setup-token`) are inference-only and read
  403 on the usage endpoint by design (no profile scope).
- Refresh uses the direct OAuth grant
  (`POST https://console.anthropic.com/v1/oauth/token`) and writes the rotated
  credential back to the vault container only.
- Long-lived tokens never expire and skip refresh.

## Removed legacy model

The previous host-based model (profile-home mirrors, macOS Keychain services,
native-credential generation checks, ownership verification against local
`.claude.json`) has been removed. There is no host mirror to drift, so no
generation comparison is needed.
