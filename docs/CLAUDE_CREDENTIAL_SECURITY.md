# Claude credential storage and safety model

## Storage layout (vault-only)

The Docker vault container is the single source of truth. asx never reads the
host secure store, the macOS Keychain, host `~/.claude` files, or inherited environment
as runtime sources of provider credentials. The launcher can still read non-secret
settings and reuse local session history.

- Container credential: `/home/<user>/.claude/.credentials.json`
  (fallback `/home/<user>/.claude.json` for long-lived-token captures).
- Shape: `{ claudeAiOauth: { accessToken, refreshToken, expiresAt, rateLimitTier, subscriptionType } }`,
  or `{ type: 'claude-code-oauth-token', token }` for `--long-lived` setup tokens.
- Login (`asx login claude [--long-lived]`) runs inside the container; the
  credential never lands on the host.

## Usage and refresh

- Usage reads `GET https://api.anthropic.com/api/oauth/usage` with the vault
  credential's access token. ASX identifies its own poll as `asx`, rejects redirects,
  and does not replay a failed read through a second HTTP client. This does not
  change the headers of requests originating in Claude Code's native relay.
- A 401/403 from usage is not proof that the account was banned. The text view
  reports the denial rather than inferring usage from local history. A setup
  token can lack the profile scope needed to read usage.
- Refresh uses the direct OAuth grant
  (`POST https://platform.claude.com/v1/oauth/token`) and writes the rotated
  credential back to the vault container only.
- ASX does not automatically refresh pasted long-lived tokens.

## Launch and relay

The launcher removes inherited `ANTHROPIC_API_KEY` and strips provider auth
settings from the scratch configuration. It supplies a gateway token instead:
`CLAUDE_CODE_OAUTH_TOKEN` for the account-bound relay and `ANTHROPIC_AUTH_TOKEN`
for the model-aware path. The relay substitutes the selected vault credential
upstream; it is not an end-to-end tunnel. These measures describe ASX's storage
and transport, not whether a subscription permits third-party intermediaries.
See [Claude provider notes](./providers/claude.md#claude-code--asx--claude-무엇이-그대로-가나).

## Removed legacy model

The previous host-based model (profile-home mirrors, macOS Keychain services,
native-credential generation checks, ownership verification against local
`.claude.json`) has been removed. There is no host mirror to drift, so no
generation comparison is needed.
