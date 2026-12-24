# Architecture (ASX v2)

ASX v2 runs natively on **Bun 1.5.0** (`bun:sqlite`, `Bun.serve`, `bun test`) with all state under **`~/.asx/`**.

## Layers

1. **Storage & Locking (`src/store/`)**
   - `paths.ts`: Resolves `~/.asx/` (`accounts.json`, `settings.json`, `stats.sqlite`, `profiles/`, `locks/`, `unclaimed/`, `logs/`).
   - `fsutil.ts`: Atomic writes (`0600` temp file + `rename`) and symlink helpers.
   - `lock.ts`: `mkdir`-based directory locks with stale takeover and Claude Code `proper-lockfile` 2-stage lock cooperation (`.oauth_refresh.lock` → `<profile>.lock`, 60s staleness).
   - `accounts.ts`: Zod-validated `~/.asx/accounts.json` (`native_profile`, `single_slot`, `env_key`).
   - `sqlite.ts`: `bun:sqlite` WAL database (`transcript_cursors`, `requests`, `counters`, `quotas`, `usage_history`, `poll_state`, `sessions`, `session_search` FTS5).
   - `unclaimed.ts`: Append-only stash for consumed OAuth refresh successors when persistence fails.

2. **Platform Primitives (`src/platform/`)**
   - `macos-keychain.ts`: `/usr/bin/security` wrapper (`-i` stdin + `-X` hex, 4096B fallback, 5s timeout, `rc=44` miss vs error, 60s failure backoff, NFC-hashed Claude service names).
   - `process.ts`: Active CLI PID detection per profile (`.asx-pids/*.pid`, Claude `sessions/*.json`, `pgrep -x agy`).
   - `os-service.ts`: macOS `launchd` (`~/Library/LaunchAgents/dev.asx.daemon.plist`, `Aqua` session) and Linux `systemd --user` unit management. Linux checks the user manager before writing a unit and restores the previous unit if registration fails.
   - `linux-process.ts` starts a detached Bun daemon when no user unit or manager is available. Service operations share a directory lock per ASX home. Linux verifies the process command line and home in `/proc` before sending SIGTERM.
   - `daemon-health.ts` matches a live PID from `daemon.pid` with the service identity and PID returned by `/healthz` for status and usage refresh.

3. **Providers (`src/providers/`)**
   - `claude.ts`, `codex.ts`, `agy.ts`, `other-native.ts` (`grok`, `devin`, `pi`), `env-provider.ts` (`zai` + generic `env_key`).
   - `login.ts` coordinates native login with launch and refresh. Re-login runs in a temporary directory and commits validated credentials to the registered profile. Registration changes `credentialId` so a late quota response cannot restore an old authentication error.
   - The agy slot lock lives alongside the user-wide token file in `~/.gemini/antigravity-cli/` so separate ASX homes serialize slot changes. A live token must match the local account before it can replace that account's snapshot.

4. **Launcher (`src/launcher/`)**
   - `share.ts`: Symlinks non-secret user settings/skills into isolated profiles (never shares session history).
   - `codex-sessions.ts` builds an opt-in per-account Codex home with links to the default session store and its writer locks. Credentials and configuration point to the launching profile.
   - `select.ts`: Launch-time account selection based on cached quotas and priority.
   - `run.ts`: Isolated harness execution, env scrubbing, and harnessless env injection.
   - `src/sessions/transfer.ts` handles session resume and portable history conversion.
   - `src/ui/usage.ts` registers the summary, live, chart, and history views. All read SQLite. Manual refresh and due polls use the matching local daemon or a standalone poller when it is stopped.
   - `src/usage-pace.ts` calculates the quota estimate, status and representative window for CLI and dashboard. The daemon sends the same window as `headline` for the native menu bar.
   - `src/ui/completion.ts` generates shell scripts and reads Commander metadata and local account names for Tab completion.

5. **Background Service (`src/daemon/`)**
   - `poller.ts`: Quota polling with proactive (expiry-buffer) and reactive (401) idle-only OAuth refresh, exponential backoff, and 6h backoff on terminal refresh errors (`invalid_grant`, `refresh_token_reused`). Overlapping refreshes share work per account. Each successful snapshot updates quotas and records changed percentages, reset boundaries and hourly heartbeats in one transaction. Failed polls keep the last good snapshot.
   - `GET /api/usage` and `POST /api/usage/refresh` return the next scheduled poll as Unix milliseconds in `x-usage-next-refresh-at` when accounts are enabled. The dashboard and menu bar have separate cache read schedules.
   - `transcript-indexer.ts`: Incremental `.jsonl` parser populating `requests`, `counters`, `sessions`, and FTS5 `session_search`.
   - `codex-history.ts` reads paginated Codex messages from native SQLite stores in read-only mode. System homes contribute only search entries to the transcript indexer.
   - `server.ts`: Localhost-only (`127.0.0.1`) HTTP API serving `/healthz`, `/api/accounts`, `/api/usage`, `/api/settings`, `/api/stats/*`, `/api/sessions`, and `/dashboard/`.

6. **Desktop & Dashboard (`desktop/`, `dashboard/`)**
   - `desktop/main.swift`: Native macOS menu bar app reading `~/.asx/settings.json` and polling `http://127.0.0.1:<port>`.
   - `desktop/asx-tray.py` uses optional PyGObject, GTK 3 and Ayatana AppIndicator bindings on Linux. `src/platform/linux-tray.ts` manages the indicator separately from the daemon.
   - `dashboard/`: React + Tailwind local dashboard (Accounts with quota and token stats, Sessions FTS5 Search, Settings).
