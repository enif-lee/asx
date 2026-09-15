# Claude credential storage and safety model

## Storage layout

- **macOS:** asx stores each Claude profile credential in Claude Code's profile-specific Keychain service:
  `Claude Code-credentials-<sha256(NFC(config_dir)).slice(0, 8)>`
- **Linux/Windows:** the credential is stored at `<profile-home>/.credentials.json` with mode `0600`.

The profile home is created under the platform asx configuration directory with mode `0700`.

## Keychain derivation

asx mirrors Claude Code's profile service derivation:

1. Use `CLAUDE_SECURESTORAGE_CONFIG_DIR` when the property is defined.
2. Otherwise use `CLAUDE_CONFIG_DIR` when defined.
3. Otherwise use the unsuffixed default service.
4. Normalize the exported string to Unicode **NFC**.
5. Hash the raw string. Do not resolve symlinks or remove trailing separators.

Defined-but-empty `CLAUDE_SECURESTORAGE_CONFIG_DIR` means the default secure storage, matching Claude Code. A custom secure-storage directory gets no unsuffixed fallback. An explicit config directory that resolves to `~/.claude` is still the default profile and may fall back to Claude's legacy unsuffixed item.

## Keychain operation semantics

The macOS wrapper always invokes `/usr/bin/security` with a five-second timeout.

- `find-generic-password` exit code `44` means **not found**.
- Any other read failure is **unavailable** and propagates as `ClaudeKeychainError`.
- Writes are sent through `security -i` as UTF-8 hex (`-X`) so credentials do not appear in process argv. Very large payloads fall back to hex argv rather than risk `security -i`'s 4096-byte line truncation.
- Item existence checks do not request the secret and therefore cannot trigger a Keychain prompt.
- A true Keychain miss may fall back to the profile's plaintext Claude credential. An unavailable Keychain does **not** silently fall back: the plaintext file may contain an older token generation after a keychain-only Claude refresh.

## Credential capture and ownership

During vault login capture (`asx login claude`), asx snapshots one identity and one credential, then verifies them:

- `.claude.json` supplies email, account UUID, and organization UUID.
- The credential access token is resolved through Claude's OAuth profile endpoint.
- UUID comparison wins when both sides have a UUID; email is the fallback.
- Organization is checked when the resolved response provides it.
- Resolved disagreement refuses the capture. Network/schema resolution failure remains advisory for compatibility.
- Before saving, asx rechecks identity and the refresh-token lineage fingerprint. A concurrent login or token rotation aborts the capture.

## Refresh generation safety

A refresh-token lineage is represented by a SHA-256 fingerprint of the refresh token. For credentials in the same lineage, `claudeAiOauth.expiresAt` orders generations.

Before refreshing, asx compares the native credential with the stored profile credential. If the native credential is a newer generation, refresh is refused and the newer credential should be loaded/adopted first. After a refresh, native sync happens only when both stores were on the same refresh lineage.

## Profile lifecycle

- Profile deletion reports a Keychain cleanup failure instead of silently leaving an inaccessible secret.
- Profile rename writes and verifies the new Keychain service before deleting the old service.
- Claude login seeding removes the profile-hashed stale Keychain entry before writing a fresh plaintext seed.
