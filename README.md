# ASX v2

Multi-account manager, isolated launcher, background quota daemon, and unified session search for coding CLIs. Built on **Bun 1.5.0**.

## Key Principles

- **No API Proxy / No Docker Vault**: Native CLIs communicate directly with upstream providers using their own credentials and protocols.
- **Profile Isolation**: `claude` (`CLAUDE_CONFIG_DIR`), `codex` (`CODEX_HOME`), `grok` (`GROK_HOME`), `devin` (`XDG_DATA_HOME`/`XDG_CONFIG_HOME`), and `pi` (`PI_CODING_AGENT_DIR`) run in isolated per-account profiles under `~/.asx/profiles/`.
- **Single-Slot Switch for `agy`**: Because `agy` uses a machine-wide OS Keyring slot (`gemini`/`antigravity`), `asx` snapshots and atomically switches `agy` credentials with running-process protection.
- **Harnessless Providers (`zai` etc.)**: Registered with API keys in `~/.asx/accounts.json` (`0600`) and automatically injected via environment variables when launching `claude` or `codex`.
- **Idle-Only OAuth Refresh**: The background daemon polls quotas and refreshes expired tokens **only when no CLI process is active** on that profile, cooperating with Claude Code's `proper-lockfile` locks.
- **Unified Session Search (FTS5)**: Search profiles and default homes in the local FTS5 index. Codex accounts are isolated by default and can opt into the default session store.
- **Session Portability**: Eligible Claude and Grok sessions support conversion to another harness. Shared Codex sessions resume in place with the same thread ID. Private Codex sessions stay with their owner.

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
asx codex -o               # skip the picker and select the highest remaining percentage
asx claude work -b         # -b/--bypass: full-access mode (codex: --yolo); --auto: harness auto-approval mode
                           # in the account picker, Tab cycles default / auto / bypass
asx cx -b                  # short names: cl=claude cx=codex ag=agy gr=grok dv=devin p=pi
asx claude zai-main        # injects Z.AI ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN
asx codex work-codex
asx desktop work-codex     # macOS ChatGPT.app
asx desktop work           # macOS Claude.app, separate sign-in per profile
asx agy google-work

# 3. Start the daemon and register it with launchd or systemd when available
asx service install
asx status

# 4. Usage, stats, and unified session search
asx usage --refresh
asx stats --days 7
asx ss "keychain"                         # short for asx sessions "keychain"
asx sessions                              # recent sessions; ←/→ picks an eligible account, m changes mode, Del twice deletes eligible profile files
asx sessions "keychain" --resume 1
asx sessions --resume <id> --to work2     # continue with an eligible account
```

## Login and re-login

Install the provider's CLI first. Run `asx login` to pick a provider and name, or
pass both on the command line. Codex and Grok offer a device-code option in the
interactive menu. With both arguments supplied, ASX keeps the native login
default unless you select a method explicitly.

```bash
asx login codex work-codex --device-auth
asx login grok work-grok --device-auth
asx login devin work-devin --force-manual-token-flow
asx login agy google-work --from-live
```

| Provider | Login options |
| --- | --- |
| Codex | `--device-auth`, `--with-api-key` or `--with-access-token`. The latter two read from stdin. |
| Grok | `--device-auth` or `--oauth` for browser login. |
| Claude | `--claudeai` or `--console`, with optional `--email`, `--sso` and `--browser`. For a token from `claude setup-token`, use `--long-lived` with `CLAUDE_CODE_OAUTH_TOKEN`, stdin or the hidden prompt. ASX stores this token in the profile and passes it only to the CLI. |
| Devin | `--force-manual-token-flow` for remote login. |
| Pi | Run `/login` in Pi and exit, or supply a Pi `auth.json` object in `PI_AUTH_JSON`. ASX retains other provider entries during re-login. |
| agy | Sign in inside the agy TUI and exit. `--from-live` captures the current login without starting agy. |

Close active sessions before reusing an account name. Re-login keeps the profile,
label, priority and disabled state. Use a new name for a different identity.
Renaming leaves the existing directory in place. Reusing the old name allocates
a separate directory. ASX can compare identities only when the CLI supplies
identifiers. If a previously identified user cannot be verified, choose a new name.

All ASX homes under one OS user share the agy slot. Before replacing a live login
that cannot be matched to the active account, ASX saves a recovery copy under
`$ASX_HOME/unclaimed/agy-*/` and prints the path. Treat these files as credentials.
Removing the active agy account leaves no account selected. Run `asx use agy <name>`
to switch explicitly.

For Z.AI, use `asx add zai <name>`. Enter the key at the hidden prompt or provide
`ASX_ZAI_API_KEY`. ASX checks it against the Z.AI Coding Plan models endpoint
before saving it. Use a custom provider ID for other API services.

To import an existing host login, preview with `asx import --dry-run`.
By default, import moves credentials into the profile. Use `--copy` to keep the
host login. Concurrent use of copied OAuth credentials can cause refresh conflicts.
agy always uses a snapshot. Non-interactive import requires `--yes`.

## System sessions and shared Codex history

`asx sessions`, `asx ss` and `asx search` include default homes by default.
Use `-a system:codex`, `system:claude`, `system:grok`, `system:agy` or
`system:gemini` to select one. Search indexes user and assistant text,
titles, paths and timestamps locally in `$ASX_HOME/stats.sqlite`. The
localhost sessions API can also return matches. Use the original CLI to
delete system sessions. Archived Codex threads are excluded from search.

```sh
asx config system-sessions off         # remove system search entries, keep original files
asx config system-sessions on          # rebuild on the next scan
asx config sessions                    # global Codex default, initially isolated
asx config sessions shared -a work    # opt in just this native account
asx config sessions shared -a work2
asx config sessions -a work2          # effective policy
asx ss -a system:codex "keyword"
asx ss -a system:codex -r <id> --to work2
asx config sessions isolated -a work2 # return to the account's private history
asx config sessions inherit -a work2  # follow the global policy again
```

`asx config sessions shared` sets the default for all native Codex accounts
without overrides. Changes apply to new launches. End the previous writer
before resuming the same thread. The default home (`~/.codex`) owns shared
history. A shared account can read and change that history, including new
turns written by other shared accounts. Only opt in accounts you trust with
those conversations. ASX stats attributes this history to `system:codex`.
A private thread always resumes under its original account through `asx ss`,
even after opting into sharing. No private history is migrated. Use
`-a` to distinguish identical IDs from separate homes.

ASX uses a stable directory per profile under `$ASX_HOME/codex-session-homes`.
Keep these directories in place because Codex stores absolute rollout paths.
The view links session files, the native state and thread history databases,
turn metadata, goals and writer locks to the default home. Codex state also
contains project and runtime metadata. Authentication, configuration and logs
remain separate between accounts. Use `asx codex <account> logout` for logout.
This integration was checked with Codex CLI 0.179.0 and file-based credentials.
The shared store depends on Codex's local file layout.

## Token usage and estimated API cost

```sh
asx stats                           # last 7 × 24 hours by provider, account and model
asx stats daily --days 30           # 30 local calendar days including today
asx stats --daily --provider codex  # ASX and default Codex sessions
asx stats -a system:claude          # only the default Claude home
asx stats weekly                    # current week and three previous weeks
asx stats chart                     # last 7 calendar days, stacked by provider
asx usage chart --cost              # daily estimated USD, also asx u c --cost
asx stats chart --weekly --cost     # weekly estimated USD
asx stats chart --days 14 --metric requests -p claude
asx stats --json                    # totals, byProvider, byAccount, byModel, daily, weekly and pricing
```

Daily and weekly reports (also `--daily` and `--weekly`) show provider totals
and models used in each period. Weeks start on Monday in local time.
`--days` counts calendar days including today in reports grouped by date and
in charts. A week at the edge of the selected range can be partial.
`asx usage chart --cost` uses the same token history and prices as
`asx stats chart --cost`. It accepts usage account and provider selectors,
`--days`, `--weekly` and `--json`. Without `--cost`, `usage chart` shows quotas.

Text charts use up to 75 columns (about 600 px at 8 px per cell).
Bar segments and legends use the same provider colors as the dashboard.
Distinct shading keeps the series readable without color.
Charts scale each bar to the largest period for `tokens` (default), `cost`
or `requests`. A dash marks a period without records. An ellipsis folds
gaps longer than 31 periods. JSON always contains the underlying breakdowns.

The CLI reads usage metadata from ASX profiles and the default homes below.
Stats and the optional local session search index are independent. When a
request is present in multiple homes, the ASX profile takes precedence.
Indexed requests remain available as a fallback for removed transcripts.

| Account | History |
|---|---|
| `system:codex` | `~/.codex/{sessions,archived_sessions}` |
| `system:claude` | `~/.claude/projects`, including subagents |
| `system:gemini` | Gemini CLI `~/.gemini/tmp/*/chats` |
| `system:agy` | AGY shared `~/.gemini/antigravity-cli/brain` full transcripts |
| `system:grok` | `~/.grok/agent-host/sessions/*/usage.json` |

Input includes cache reads and writes. Cache hit rate is cache reads divided
by total input. Claude records ordinary input, cache writes and cache reads
separately, while Codex includes cached tokens in its input count. Output includes reasoning. Total is
input plus output. Tables and JSON omit empty periods. Grok reports
per-turn totals by model, so ASX uses the average input size per call for
long-context pricing when multiple calls share a turn.

Estimated USD uses [OpenRouter model prices](https://openrouter.ai/api/v1/models)
for OpenAI, Anthropic, Google and xAI. Running stats refreshes
`$ASX_HOME/openrouter-prices.json` at most once per 24 hours. The public GET
sends no account or session data. If unavailable, ASX uses the last price
table or its bundled snapshot. The price date is shown in the report.
All days use the same rates. These are token-only estimates, excluding
subscriptions, tools and discounts. Missing cache rates use the input rate.
Unmatched models count toward token totals but have no estimate. An asterisk
marks partial costs, and `N/A` indicates no matched prices.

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

## Background service

Use `asx start`, `stop`, `restart`, and `status` for the daemon and desktop indicator.
Use `asx svc start|stop|restart|status` for the daemon alone. The Background Service
menu in `asx ui` also manages the daemon. The dashboard opens at
[127.0.0.1:8080/dashboard/](http://127.0.0.1:8080/dashboard/) by default.
Set `daemonPort` in `$ASX_HOME/settings.json` to change the port and restart ASX.

- **macOS** uses a launchd LaunchAgent. Build the optional menu bar with `bun run build:desktop`.
- **Linux with a user systemd session** uses `asx svc install` to register and
  start `asx-daemon.service`. Run `asx svc uninstall` to stop and unregister it.
  If you already started a direct daemon, run `asx stop` before registering it.
- **Linux without a user systemd session**, including many containers and WSL
  installations, runs a detached Bun process. `asx svc install` starts it without
  registering automatic startup. `asx start` also works before installation.
  `asx svc uninstall` stops the direct daemon. If a systemd unit already exists,
  reconnect to the user manager to unregister it. ASX leaves shell startup files
  unchanged. Replace any old `nohup` hook with `asx svc start` only if you want
  every new shell to start the daemon again. For container startup use the
  container's startup script. Direct mode has no automatic crash recovery.

`asx status` reports the manager, registration, running state and API health
separately. When the systemd user manager is unreachable, an existing unit has
unknown registration status. The direct daemon writes `daemon.pid` and
`logs/daemon.log` under `ASX_HOME` (default `~/.asx`). Use distinct ports for
different homes. Only one home per user can register the systemd unit.
Other homes can use direct mode with `asx start`. Linux checks the process against the home before stopping it.

### Optional Linux tray

In a graphical session, `asx start` also launches an Ayatana AppIndicator.
Its menu shows cached quota usage, opens the dashboard and lets you quit the
tray independently. The desktop must support AppIndicator icons. On Ubuntu,
install the optional bindings with
`sudo apt install python3-gi gir1.2-gtk-3.0 gir1.2-ayatanaappindicator3-0.1`.
The CLI and daemon work without a display or these packages.

## Launch shortcuts

```sh
asx alias install                # add the Zsh hook once
asx alias status                 # show installation state and startup file
asx alias set dx demo1.codex     # assign a shortcut to an existing account
asx alias set agr grok --provider # customize a harness shortcut
asx alias                        # list configured shortcuts
```

Start a new shell after installing or changing aliases. The defaults are
`acdx` for `asx codex`, `acld` for `asx claude` and `aagy` for `asx agy`. Existing shell commands
take precedence. Bash users can add `eval "$(asx alias --shell)"` to ~/.bashrc.

`dx -b`, `acdx dx -b`, `asx @dx -b` and `asx codex dx -b` launch the same profile.
An exact account name takes precedence over an alias, then ASX tries a
case-insensitive prefix among enabled accounts for the selected harness.
For example, `asx codex demo1` selects `demo1.codex` if unique. Multiple
matches open a filtered picker in a terminal or report candidates and exit
in scripts. Unmatched words go to the harness. If a subcommand matches an
account prefix, specify the account first, e.g. `asx codex demo1.codex exec`.

Aliases follow account renames. Use `asx alias remove dx` to remove an alias
or restore a provider default. `asx alias uninstall` removes the Zsh hook.

### Automatic account selection

```sh
acdx -o                    # select from all enabled Codex candidates
acld -o work               # select among names starting with work
aagy -o -b                 # auto-select and bypass for this launch
```

`-o` skips the picker and compares its cached remaining percentages.
ASX uses an exhausted window first, otherwise the 7-day window when available,
then the first applicable window. Known percentages rank ahead of missing data.
Ties and accounts without quota data follow the existing picker order.
An exact account name or alias still selects that account.

`-o` does not change permissions. Combine it with `--auto` for automatic
approval review or `-b` for bypass, e.g. `acdx -o --auto`.

### Interactive settings

Run `asx config` in a terminal to review permissions, the statusline, system search and Codex session settings.
Use ↑/↓ to move and ←/→ to change a value. An asterisk marks unsaved edits.
Enter saves all changes and exits. Esc, q or Ctrl+C discards them. When
piped, the command prints the current values without writing settings.

### Shared statusline

```sh
asx config statusline       # print on or off (default on)
asx config statusline on    # install or refresh all registered accounts
asx config statusline off   # restore prior statuslines and stop automatic installation
```

ASX installs its Bun renderer on login, import, account creation and CLI launch
for Codex, Claude Code and AGY. It shows the directory, Git branch, model,
effort, permission mode, context usage, agent state and ASX account when
available. For example, `repo (main) │ 6.3 Astra (med) │ ctx 35% │ [asx] demo`.
Before the first prompt, Codex may report only `approval=never`. ASX then
shows `[bypass]` if the launchers reporting a mode for that profile and
directory all used bypass. If they disagree, ASX keeps `[approval=never]`
until Codex supplies permission details.
Branch names are limited to 30 characters including the ellipsis and shrink
further as needed. When Codex runs the statusline outside the terminal,
ASX uses the launcher width for the matching profile and working directory.
Multiple windows in that directory use the narrowest width. Short branch
names take priority over dividers on small screens. Effort levels display as `xhi`, `hig`, `med` and `low`.
Missing context usage displays as `0%`. ASX uses one row and
shortens or hides fields on narrow terminals. The CLI may still show its own
shortcut hints or permission badges on a separate row. Restart existing sessions
to pick up changes.

Codex uses an MCP server in the profile's config.toml. Claude and AGY use a
statusLine command in settings.json. Shared Claude settings and AGY's single
home also affect launches outside ASX. ASX saves the previous statusline
beside the settings file in a private `.asx-statusline.json` sidecar.

### Default launch permissions

One setting applies to all harnesses and account aliases. If a harness
does not support the saved mode, it uses `default`. Explicitly requesting an
unsupported mode (e.g. `asx pi --auto`) returns an error. Bypass skips approval
prompts and can disable sandboxing.

```sh
asx config permit           # print the current mode
asx config permit bypass    # skip approvals
asx config permit auto      # use automatic approval review
asx config permit default   # restore native permissions (initial setting)
acdx --no-bypass            # use native permissions once
acdx --auto                 # use auto mode once
acdx -b                     # bypass once
```

Place ASX mode flags before or immediately after the account name, e.g.
`asx codex work --no-bypass exec`. Flags after `exec` are passed to Codex
and cannot override the ASX default.

These settings apply to CLI launches and the interactive launcher. Session
transfer and desktop launches keep their own permission behavior.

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
