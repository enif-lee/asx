# ASX v2

Multi-account manager, isolated launcher, background quota daemon, and unified session search for coding CLIs. Built on **Bun 1.4**.

## Key Principles

- **No API Proxy / No Docker Vault**: Native CLIs communicate directly with upstream providers using their own credentials and protocols.
- **Profile Isolation**: `claude` (`CLAUDE_CONFIG_DIR`), `codex` (`CODEX_HOME`), `grok` (`GROK_HOME`), `devin` (`XDG_DATA_HOME`/`XDG_CONFIG_HOME`), and `pi` (`PI_CODING_AGENT_DIR`) run in isolated per-account profiles under `~/.asx/profiles/`.
- **Single-Slot Switch for `agy`**: Because `agy` uses a machine-wide OS Keyring slot (`gemini`/`antigravity`), `asx` snapshots and atomically switches `agy` credentials with running-process protection.
- **Harnessless Providers (`zai` etc.)**: Registered with API keys in `~/.asx/accounts.json` (`0600`) and automatically injected via environment variables when launching `claude` or `codex`.
- **Idle-Only OAuth Refresh**: The OS background service (`launchd` / `systemd --user`) polls quotas and refreshes expired tokens **only when no CLI process is active** on that profile, cooperating with Claude Code's `proper-lockfile` locks.
- **Unified Session Search (FTS5)**: Each profile keeps its own isolated session history, while the background indexer incrementally parses `.jsonl` transcripts into `~/.asx/stats.sqlite` (`bun:sqlite` WAL + FTS5) for cross-account search and instant `--resume`.
- **Session Portability**: A session can be continued with another account or another harness. Claude Code, Codex and Grok sessions are converted natively through a neutral history format (messages, tool calls and results; reasoning is not carried over); other harnesses receive the history as the first prompt. The original session is never modified.

## Data Directory

All configuration, isolated profiles, locks, logs, and SQLite databases live under **`~/.asx/`** (override with `ASX_HOME`).

## Quick Start

```bash
# 1. Register accounts manually
asx login claude work
asx login codex work-codex
asx login agy google-work
asx add zai zai-main --api-key <key> --harness claude --model glm-4.7

# 2. Launch in isolated profiles
asx claude work
asx claude                 # account picker if several accounts (non-TTY: best account by cached quota)
asx claude work -b         # -b/--bypass: full-access mode (codex: --yolo); --auto: harness auto-approval mode
                           # in the account picker, Tab cycles default / auto / bypass
asx cx -b                  # short names: cl=claude cx=codex ag=agy gr=grok dv=devin p=pi
asx claude zai-main        # injects Z.AI ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN
asx codex work-codex
asx desktop work-codex     # macOS ChatGPT.app
asx desktop work           # macOS Claude.app, separate sign-in per profile
asx agy google-work

# 3. Install & start OS background service (launchd / systemd --user)
asx service install
asx status

# 4. Usage, stats, and unified session search
asx usage --refresh
asx stats --days 7
asx ss "keychain"                         # short for asx sessions "keychain"
asx sessions                              # recent sessions; ←/→ picks the account to resume with (every harness), m the mode (default/auto/bypass), Del twice deletes
asx sessions "keychain" --resume 1
asx sessions --resume <id> --to work2     # continue with another account; another harness gets a converted copy
```

## Google Calendar rules

New rules start off. Choose the ASX account and calendar, then enable the rule.
Overlapping rules share one event for each account, coupon and expiration on a calendar.
Changing the Google account pauses the rule until you enable it again.
On sync, ASX removes tracked future coupon events from the previous destination
after a rule changes or is deleted, unless another active rule covers them.
Turning off calendar sync pauses automatic changes.

## Usage and menu bar

| Command | Result |
| --- | --- |
| `asx u` | Cached quota table with all limits, resets and credits. `*` marks the selected account and `[run]` a running profile. |
| `asx u --compact` | One row per account. `●` marks a running profile. |
| `asx u cx`, `asx u work` | Filter by provider or account. Supports multiple targets (`asx u a b`, `asx u a,b`), repeated/comma `-a`/`-p`, and prefix/partial/glob patterns (`demo1.`, `team1`, `demo*.codex`). Use `-a` for reserved names like `c` or `live`. |
| `asx u -r` | Refresh now. `-f` and `--force` also work. |
| `asx u --full` | Include estimates and pace differences in the table. |
| `asx u c` | Chart the last 48 hours. Automatically renders a high-DPI inline pixel image on Ghostty/Kitty/WezTerm/iTerm2 (also in `usage live`) with pre-reset peaks and gridline-aligned values (`--no-values` hides curve values; `--no-image` forces 2×4 Braille text). |
| `asx u c cx --from 7d -w 5h` | Chart the Codex five-hour window over a week. |
| `asx u c --live`, `asx u c cx -l` | Watch the summary and chart together. |
| `asx u -l`, `asx u l`, `asx usage live` | Live usage. Add `--no-chart` to start with the table alone. |
| `asx u h work --limit 20` | Show the newest samples first. Defaults to 14 days and 200 records. |

Use **↑/↓** to focus an account, **←/→** to change the window, **c** to toggle the chart,
**f** for details, **r** to refresh, and **q** or **Esc** to exit. `asx ui` offers the same
live view. `--interval` sets the live cache check interval in seconds. The legacy `-i` option accepts minutes. The daemon schedules
provider requests. Pipes and `--json` produce one result and exit.

Charts and history support `-p`, `-a`, `-w`, `--from`, `--to` and `--json`. Use relative
times (`90m`, `48h`, `7d`, `2w`), ISO timestamps, or Unix seconds or milliseconds.
Samples begin with the first successful poll. Resets drop back to 0%.
To read a pre-2.0 database separately, use `asx u h --legacy-db /path/to/stats.sqlite`
or `asx u c --legacy-db /path/to/stats.sqlite`. This opens the old file read-only.

The estimate is the percentage of the quota window that has elapsed. Subtract it
from actual usage to get the deviation in percentage points (pp).

| Deviation | Color |
| --- | --- |
| Above +10 pp or fully exhausted | Red |
| Above 0 through +10 pp, including +10 pp | Yellow |
| At or below 0 pp | Green |
| No usable time range | Gray |

Credits and Extra charges are amounts and do not affect pace. The menu bar displays
up to six visible accounts in dashboard order. Drag Accounts cards to reorder and
use Settings to hide accounts. Each bar shows **remaining** quota in the most urgent
window (red first, then yellow, green, gray, with least remaining breaking ties).
Running profiles pulse in place unless Reduce Motion is enabled. A stale bar has an
end marker. Hover for window, remaining quota, activity and update times.
The popover shows usage and resets. Like `asx usage`, it shades the gap up to
the estimate in gray. Above the estimate, the excess is bright and the portion
up to the estimate is dim. The icon uses the same shading for remaining quota.
Use the chevron on a menu bar account card to expand or collapse secondary
limits, token counts and error messages. The web dashboard labels this button
Details or Less and also shows the numeric estimate.

Use `asx start`, `stop`, `restart`, and `status` for the service and macOS menu bar.
`asx svc install` and `asx svc uninstall` manage registration. The existing
`asx svc start|stop|status` commands operate on the daemon alone.

## Shortcuts and shell completion

| Command | Aliases |
| --- | --- |
| `sessions` | `ss`, `search` |
| `usage` | `u` |
| `usage chart`, `usage history`, `usage live` | `u c`, `u h`, `u l` |
| `stats` | `stat` |
| `status` | `st` |
| `service` | `svc` |
| `list`, `rename`, `remove` | `ls`, `mv`, `rm`, respectively |
| `ui` | `menu` |

Use `asx ss -p codex -n 10` to list ten recent Codex sessions. Resume a row with the
same filters and `-r 1`, or pass a full ID or a unique ID prefix. Numbers select rows.
If two accounts have the same session ID, use `--account` to pick the source.

Add the matching line to your shell configuration, or run it once for the current shell.

```sh
# Zsh (~/.zshrc), after compinit
source <(asx completion zsh)

# Bash (~/.bashrc)
eval "$(asx completion bash)"

# Fish (~/.config/fish/config.fish)
asx completion fish | source
```

Press Tab after `asx u c `, `asx svc `, `asx ss --`, `asx ss --account ` or `asx cx `.
Suggestions include commands, aliases, options, providers and local account names.
Completion uses the current `ASX_HOME` and does not start a harness or refresh quotas.

## Development

```bash
bun install
bun test
bun run typecheck       # CLI, daemon and dashboard
bun run build
bun run build:desktop   # macOS menubar app (Swift)
```

### Desktop and agy launch behavior

ASX skips direct agy token refresh unless the ASX process has
`ASX_AGY_OAUTH_CLIENT_SECRET` set. This also applies to the background daemon.
Keep the value out of source control. Login and account switching do not require it.

On macOS, `asx desktop <account>` launches an enabled native Codex or Claude account
with its own `desktop-user-data` directory inside the ASX profile. The command leaves
the active CLI account unchanged. Quit the instance before renaming or removing its profile.

- Codex uses `/Applications/ChatGPT.app` with the profile's `CODEX_HOME` and
  `CODEX_ELECTRON_USER_DATA_PATH`. Tested with ChatGPT 26.1212.42035.
- Claude uses `/Applications/Claude.app` with the profile's `CLAUDE_CONFIG_DIR` and
  `--user-data-dir`. Tested with Claude 19.28495.1. **Sign in separately in each new
  Desktop profile.** ASX does not transfer CLI credentials or verify which account you
  sign in with. `asx claude <account> --desktop` delegates to the CLI and can reuse the
  default Desktop instance.

These profile overrides are experimental and version-dependent. Check the signed-in identity
in the app before use. `asx agy <account> --hub` starts the agy web UI using the shared
credential slot.

In agy 1.5.32, Auto is the default Agent Mode. `-b` passes `--dangerously-skip-permissions`
and can still display Auto. It skips tool prompts subject to policy and deny rules.
Plan approval is separate. `--auto` explicitly selects `--mode auto`.
