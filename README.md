# asx

<p align="center">
  <img src="docs/assets/asx-title.svg" alt="asx - multi-account switcher for AI coding agents" />
</p>

**Multi-account switcher for LLM coding tools.**

Store each profile's credential in its own `0600` home directory and switch between accounts instantly.

## ✨ Features

- **Multiple accounts, one workflow**: Keep work, personal, and team accounts for Claude Code, Codex, Grok, Z.AI, Pi, Devin, and other providers.
- **Vault-first login**: `asx login` runs the native login inside the Docker vault container (stdio-proxied) under an isolated Linux user; `--host` keeps the legacy native host flow.
- **Fast account switching**: Make a saved profile active with `asx switch` and keep `asx list` honest about what is currently loaded.
- **Gateway-backed harness launch**: Run host agents with LLM endpoints pointed at the ASX gateway (`asx claude`, `asx codex`, ...).
- **Usage at a glance**: Show live quota with `asx list -u` (compact table with pace bars) and per-window bars on the dashboard.
- **Safer login management**: Save existing sessions before new logins, load current sessions into profiles, and keep each profile's credential in its own `0600` file.
- **Cross-platform installer**: Install from GitHub Releases on macOS, Linux, and Windows.

## 📦 Installation

macOS / Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/enif-lee/asx/main/install.sh | sh
```

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/enif-lee/asx/main/install.ps1 | iex
```

The installer downloads the latest GitHub Release package. If Node.js with `npm` or `pnpm` is not available, it installs Node.js LTS first.

Development install:

```bash
npm install
npm run build
npm install -g .
```

## 🚀 Quick Start

```bash
# List accounts
asx list

# Load current active sessions
asx load
asx load claude work
asx load codex personal

# Better multi-account flow (saves existing sessions before login)
asx login codex work
asx login claude work
asx login claude personal --long-lived
asx login grok work
asx login zai work

# Switch
asx switch claude personal
# or the short alias
asx s codex work

# See what's active + usage + live system state
asx list
asx list -u

# Start the Docker vault + gateway, then launch a host harness
asx start
asx claude
asx codex
asx agy --help

# Pick a backend from the gateway model list (e.g. personal.codex--gpt-5.6-sol)
asx status
asx dashboard
asx desktop
```

## 🖥️ Menubar Desktop Manager & OpenRouter Dashboard

ASX includes a native macOS menubar application (`desktop/asx-menubar`) and embedded web dashboard (`http://127.0.0.1:8080/dashboard`):
- **Gateway Status**: Online/offline pill, request/account/model counters, and one-click reload.
- **Accounts**: Every stored profile with one usage bar per quota window (used fill, level colors, elapsed-window shading) plus reset times and pace notes.
- **Virtual Models (`GET /v1/models`)**: Composite models (`<account>--<model>`) for Cursor, VS Code, and other OpenAI-compatible tools, with copy buttons.

## 📋 Commands

| Command | Description |
|---------|-------------|
| `asx start` / `asx stop` / `asx status` | Start, stop, or check the Docker vault + gateway stack. |
| `asx claude` / `asx codex` / `asx agy` / `asx grok` / `asx pi` | Launch the host harness with LLM endpoints pointed at the gateway. Extra args are forwarded. |
| `asx list [provider] [-u/-d]` | List stored accounts in a compact table. `-u/--usage` shows live quota bars with window-pace shading. `-d/--debug` dumps stored credentials. |
| `asx load [provider] [name]` | Register the currently active credential as a system profile. |
| `asx login [provider] [name] [--long-lived] [--vault] [--host]` | Login and store a profile. Runs inside the Docker vault (stdio-proxied) by default; `--host` runs natively on the host. `--vault [user]` picks the vault Linux user. |
| `asx rename <from> <to>` | Rename an account. |
| `asx switch <name>` (alias: `s`) | Switch the active credential. |
| `asx remove [provider] <name>` (alias: `rm`) | Remove a stored account. |
| `asx dashboard` | Open the gateway dashboard. |
| `asx desktop` | Launch the macOS menubar app. |

## 🛠 Supported Providers

| Provider     | Identifier           | Auth                                                                                  | Usage                                  |
|--------------|----------------------|---------------------------------------------------------------------------------------|----------------------------------------|
| Claude Code  | `claude`             | Native access/refresh tokens (vault Linux user by default); optional long-lived `CLAUDE_CODE_OAUTH_TOKEN` (host) | 5h / 7d bars                           |
| Codex        | `codex`              | Native `codex login`; `~/.codex/auth.json` (respects `$CODEX_HOME`)                    | Plan windows (Plus 5h+7d, Pro 7d)      |
| Grok / xAI   | `grok` (alias: `xai`) | Native `grok login`; `~/.grok/auth.json` (respects `$GROK_HOME`)                      | Weekly pool + monthly allowance        |
| Z.AI         | `zai`                | API key via `asx login zai` (host prompt); `ZAI_API_KEY`/`ZAI_KEY` for `asx load`      | Token quota via monitor API            |
| Cursor       | `cursor`             | `cursor-agent login` (vault by default); usage-summary quota API                      | Total / auto / API bars                |
| Pi           | `pi`                 | In-TUI `/login`; `~/.pi/agent/auth.json` (respects `$PI_CODING_AGENT_DIR`)             | Account label only (no quota API)      |
| Antigravity  | `agy` (alias: `gemini`) | Native sign-in; `~/.gemini/oauth_creds.json`, or `GEMINI_API_KEY`                   | Session info only (no quota API)       |
| Devin        | `devin`              | Native `devin auth login`; `~/.local/share/devin/credentials.toml` (respects `$XDG_DATA_HOME`) | Daily / weekly quota windows   |

More providers can be added easily via the adapter pattern.

## 🔐 How It Works

### System Profiles vs Isolated Profiles

- A **system profile** is registered with `asx load`. It represents the provider's normal user-level home (`~/.claude`, `~/.codex`, `~/.grok`) and does not use sharing/isolation settings.
- An **isolated profile** is created with `asx login --host`. It owns a persistent home directory under the asx config dir (e.g. `~/Library/Application Support/asx/profiles/<provider>-<name>/`, `0700`). File-based providers store the credential there using the provider's native filename (`auth.json`, `.credentials.json`, ...). Claude on macOS stores OAuth credentials in the profile-specific Keychain service derived from that home path.
- A **vault profile** is created with `asx login` (default). The native login runs inside the Docker vault container under an isolated Linux user with stdio proxied to your terminal; the captured credential is stored in the asx vault.
- Provider *native* state (your default login, used when you run the tool directly) is separate from asx profile homes:
  - Claude native credential: Claude Keychain item on macOS, `.credentials.json` on Linux/Windows.
  - Codex native credential: `~/.codex/auth.json`.
  - Grok native credential: `~/.grok/auth.json`.
  - Cursor native credential: `~/.cursor/auth.json` (macOS) or `$XDG_CONFIG_HOME/cursor/auth.json` (Linux).
  - Devin native credential: `~/.local/share/devin/credentials.toml` (respects `$XDG_DATA_HOME`).
  - Antigravity native credential: `~/.gemini/oauth_creds.json`.
  - Pi native credential: `~/.pi/agent/auth.json` (respects `$PI_CODING_AGENT_DIR`).
  - ZAI: no native agent state; asx stores the API key in the profile home.
- `asx load` reads the currently active provider-native credential and registers it as a system profile.
- `asx switch` writes a stored profile back to provider-native state when the provider has one. ZAI only updates asx's active marker and process env for the current command.

### Login And Execution

- `asx login <provider> [name]` runs the native login inside the Docker vault (`docker exec -it`, stdio-proxied) under an isolated Linux user, then captures the credential file into a vault profile. `asx login --host` keeps the legacy native host flow (isolated profile home, e.g. `CLAUDE_CONFIG_DIR` for Claude).
- `asx login claude [name] --long-lived` runs `claude setup-token` on the host, asks for the long-lived token, and stores it in the profile home for `CLAUDE_CODE_OAUTH_TOKEN` execution.
- `asx login zai [name]` asks for an API key on the host, validates it with `GET https://api.z.ai/api/coding/paas/v4/models`, then stores it in the profile home.
- `asx [harness]` (e.g. `asx claude`, `asx codex`) ensures the gateway is running, injects the gateway endpoint into a temp config/env, and spawns the host agent binary pointed at it. Extra args are forwarded; `-b/--bypass` injects full-access flags.
- `list` (and `list -u`) renders a compact table and detects the *live* credential currently loaded in the system (native keychain/auth files), marking the matching stored account in the System column.

## 🖥️ Development

```bash
npm run dev          # run with tsx
npm run build        # tsc + chmod
npm test
```

Developer guide: [Adding an Agent or Provider](docs/ADDING_AGENT_OR_PROVIDER.md)

Release:

```bash
gh workflow run "Publish Release" -f version=0.1.0
```

## 📄 License

MIT

---

Made with ❤️ for people who live in multiple LLM accounts. 
