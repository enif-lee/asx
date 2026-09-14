# asx

<p align="center">
  <img src="docs/assets/asx-title.svg" alt="asx - multi-account switcher for AI coding agents" />
</p>

**Multi-account switcher for LLM coding tools.**

Store each profile's credential under an isolated Linux user in the Docker vault and route any harness at it through one local gateway.

## ✨ Features

- **Multiple accounts, one workflow**: Keep work, personal, and team accounts for Claude Code, Codex, Grok, Z.AI, Pi, Devin, and other providers.
- **Vault-backed accounts**: Log in once with `asx login` — each profile lives under its own isolated Linux user in the Docker credential vault, mirrored for gateway fallback.
- **One gateway, any harness**: `asx start` brings up the vault + gateway + menubar; `asx claude` / `asx codex` / ... route requests through it with per-account virtual models (`$profile $name`, e.g. `ed.codex GPT 5.6 Sol`).
- **Cross-provider models**: Pick another account's model from the gateway list so one harness can talk to Claude, Grok, Z.AI, Devin, and others. Tool calling and Codex multi-agent subagents (`spawn_agent`/collab) work across providers.
- **Usage at a glance**: Show live quota, credits, and rate-limit information with `asx list -u` (compact table with pace bars).
- **Safer login management**: Log in inside the isolated vault container, keep each profile's credential in its own vault home with a host mirror.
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

# Log in through the Docker credential vault (isolated Linux user per profile)
asx login codex work
asx login claude work
asx login claude personal --long-lived
asx login grok work
asx login zai work

# See what's stored + usage + live system state
asx list
asx list -u

# Start the full stack (Docker vault + gateway + menubar), then launch a host harness
asx start
asx claude
asx codex
asx agy --help

# Pick a backend from the gateway model list (e.g. ed.codex GPT 5.6 Sol)
asx status
```

## 🖥️ Menubar Desktop Manager & OpenRouter Dashboard

ASX includes a native macOS menubar application (`desktop/asx-menubar`) and embedded web dashboard (`http://127.0.0.1:8080/dashboard`). Both are managed through `asx start` / `asx stop` — no separate commands needed:
- **Gateway Status**: Online/offline pill, request/account/model counters, and one-click reload.
- **Accounts**: Every stored profile with one usage bar per quota window (used fill, level colors, elapsed-window shading) plus reset times and pace notes.
- **Virtual Models (`GET /v1/models`)**: Short labels (`$profile $name`) for Cursor, VS Code, and other OpenAI-compatible tools, with copy buttons.

## 📋 Commands

| Command | Description |
|---------|-------------|
| `asx start` / `asx stop` / `asx status` | Start, stop, or check the full stack (Docker vault + gateway + macOS menubar app). `status` also reports menubar state. |
| `asx claude` / `asx codex` / `asx agy` / `asx grok` / `asx pi` / `asx cursor` / `asx devin` | Launch the host harness with LLM endpoints pointed at the gateway. Extra args are forwarded. `asx cursor` needs `agent-local` (`ASX_CURSOR_AGENT_LOCAL` or PATH). |
| `asx list [provider] [-u/-d]` | List stored accounts in a compact table. `-u/--usage` shows live quota bars with window-pace shading. `-d/--debug` dumps stored credentials. |
| `asx login [provider] [name] [--long-lived] [--vault-user <username>]` | Login and store a profile in the Docker vault (default). `--long-lived` stores a pasted Claude token; `--vault-user` sets a custom Linux username. |
| `asx rename <from> <to>` | Rename an account. |
| `asx remove [provider] <name>` (alias: `rm`) | Remove a stored account. |

## 🛠 Supported Providers

| Provider     | Identifier           | Auth                                                                                  | Usage                                  |
|--------------|----------------------|---------------------------------------------------------------------------------------|----------------------------------------|
| Claude Code  | `claude`             | Native access/refresh tokens (vault Linux user); optional long-lived `CLAUDE_CODE_OAUTH_TOKEN` | 5h / 7d bars                           |
| Codex        | `codex`              | Native `codex login`; `~/.codex/auth.json` (respects `$CODEX_HOME`)                    | Plan windows (Plus 5h+7d, Pro 7d)      |
| Grok / xAI   | `grok` (alias: `xai`) | Native `grok login`; `~/.grok/auth.json` (respects `$GROK_HOME`)                      | Weekly pool + monthly allowance        |
| Z.AI         | `zai`                | API key via `asx login zai` prompt (stored in the vault)                              | Token quota via monitor API            |
| Cursor       | `cursor`             | `cursor-agent login` (vault); usage-summary quota API                                 | Total / auto / API bars                |
| Pi           | `pi`                 | In-TUI `/login`; `~/.pi/agent/auth.json` (respects `$PI_CODING_AGENT_DIR`)             | Account label only (no quota API)      |
| Antigravity  | `agy` (alias: `gemini`) | Native sign-in; `~/.gemini/oauth_creds.json`, or `GEMINI_API_KEY`                   | Session info only (no quota API)       |
| Devin        | `devin`              | Native `devin auth login`; `~/.local/share/devin/credentials.toml` (respects `$XDG_DATA_HOME`) | Daily / weekly quota windows   |

More providers can be added easily via the adapter pattern.

## 🔐 How It Works

### Vault Profiles

- A **vault profile** is created with `asx login`. It owns an isolated Linux user inside the Docker credential vault (`/home/<user>` in the `asx-vault` container), where the provider-native credential lives. A copy is mirrored to the host secure store so the gateway token fallback keeps working.
- There is no current sharing control for sessions/skills/agents/hooks/settings, and no one-off profile runner. Launch uses a scratch harness home and the gateway; leftover `share` / `profileType` values on old account records are ignored.
- Re-running `asx login` for an existing name upgrades that account to a vault profile.
- Provider *native* state (your default login, used when you run the tool directly):
  - Claude native credential: Claude Keychain item on macOS, `.credentials.json` on Linux/Windows.
  - Codex native credential: `~/.codex/auth.json`.
  - Grok native credential: `~/.grok/auth.json`.
  - Cursor native credential: `~/.cursor/auth.json` (macOS) or `$XDG_CONFIG_HOME/cursor/auth.json` (Linux).
  - Devin native credential: `~/.local/share/devin/credentials.toml` (respects `$XDG_DATA_HOME`).
  - Antigravity native credential: `~/.gemini/oauth_creds.json`.
  - Pi native credential: `~/.pi/agent/auth.json` (respects `$PI_CODING_AGENT_DIR`).
  - ZAI: no native agent state; asx stores the API key in the vault.

### Login And Execution

- `asx login <provider> [name]` always logs in through the Docker vault: it ensures the vault is running, creates an isolated Linux user (or `--vault-user <username>`), and runs the provider's native login inside the container (`docker exec -it`). Docker must be running (`asx start`).
- `asx login claude [name] --long-lived` skips the OAuth flow: paste a long-lived token (or set `ASX_CLAUDE_CODE_OAUTH_TOKEN`) and it is stored in the vault.
- `asx login zai [name]` asks for an API key (or reads `ASX_ZAI_API_KEY`), validates it with `GET https://api.z.ai/api/coding/paas/v4/models`, then stores it in the vault.
- Providers without an in-vault login binary (e.g. `pi`, which only supports interactive `/login`) print guidance: finish login via `asx vault shell <user>`, then re-run `asx login` to capture the credential.
- `asx [harness]` (e.g. `asx claude`, `asx codex`) ensures the gateway is running, injects the gateway endpoint into a temp config/env, and spawns the host agent binary pointed at it. Extra args are forwarded; `-b/--bypass` injects full-access flags.
- `list -s` marks the account whose stored credential matches the live system login (native keychain/auth files).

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
