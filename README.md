# asx

<p align="center">
  <img src="docs/assets/asx-title.svg" alt="asx - multi-account switcher for AI coding agents" />
</p>

**Multi-account switcher for LLM coding tools.**

Store each profile's credential under an isolated Linux user in the Docker vault and route any harness at it through one local gateway.

## ✨ Features

- **Multiple accounts, one workflow**: Keep work, personal, and team accounts for Claude Code, Codex, Grok, Z.AI, Cursor, Pi, Devin, and other providers.
- **Vault-only accounts**: Log in once with `asx login` — each profile is an isolated Linux user in the Docker credential vault. The vault is the only credential store; the host keychain, host config files, and host env vars are never read.
- **One gateway, any harness**: `asx start` brings up the vault + gateway + menubar; `asx claude` / `asx codex` / `asx cursor` / `asx devin` / … route requests through `http://127.0.0.1:8080` with per-account virtual models (`$profile $name`, e.g. `ed.codex GPT 5.6 Sol`).
- **Cross-provider models**: Pick another account's model from the gateway list so one harness can talk to Claude, Codex, Grok, Z.AI, Cursor, Devin, and others. Same-schema requests pass through; different wires transcode through COMMON. Tool calling and Codex multi-agent subagents (`spawn_agent`/collab) work across providers.
- **Usage at a glance**: Live quota bars with `asx usage` (used fill + window-pace shading). Per-request token stats persist in `stats.sqlite`, and every usage refresh also appends a quota snapshot so `asx usage history` / `asx usage chart` can plot each account's weekly usage over time.
- **Safer login management**: Log in inside the isolated vault container; each profile's credential lives only in its own vault home.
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
asx usage

# Start the full stack (Docker vault + gateway + menubar), then launch a host harness
asx start
asx claude
asx codex
asx cursor
asx devin
asx agy --help

# Pick a backend from the gateway model list (e.g. ed.codex GPT 5.6 Sol)
asx status
```

## 🖥️ Menubar & Dashboard

ASX includes a native macOS menubar app (`desktop/asx-menubar`) and an embedded web dashboard at `http://127.0.0.1:8080/dashboard`. Both start and stop with `asx start` / `asx stop` — no extra commands. Right-click the menubar icon to quit.

The icon shows one horizontal bar per registered account (up to six; Settings can limit it to picked accounts), each filled to its remaining quota in the provider's color — Claude terracotta, Codex/OpenAI emerald, Grok sky blue, Cursor lavender, Devin blue, Z.AI gold, Pi pink, Antigravity indigo — on a translucent gray track. An in-flight request loops its account's remaining block across the line and back around; a failed account flashes red for eight seconds, and an exhausted account stays solid red. With no accounts configured (or every account hidden in Settings) the icon becomes a circled asterisk; offline dims the bars with a minus badge. Hover for per-account quota and status. Animations respect macOS Reduce Motion.

- **Gateway status**: Online/offline pill, request/account/model counters, and one-click reload.
- **Accounts**: One usage bar per quota window (used fill, level colors, dim pace estimate, bright over-pace segment) plus reset times. Drag a card to reorder the list; the order is saved to `gateway.json` (`dashboard.accountOrder`) and the menubar icon bars follow it (with more than six accounts the icon puts active and exhausted ones first). It is display only — routing still follows `accounts.json`. Accounts not in the order follow alphabetically.
- **Models** (virtual models, `GET /v1/models`): Short labels (`$profile $name`) for Claude Code, Codex, Cursor Agent Local, and other tools. Model cards have an enable toggle; catalog entries older than six months default off.
- **Settings**: Gateway target for this Mac (menubar app only: local Docker vault or a remote URL + keys, with a connection test). Pick the accounts the menubar icon shows, and edit the scalar `gateway.json` options (routing strategy, unknown-model status, session affinity, retry, cooldown, streaming) through `GET`/`PUT /api/settings`. `apiKeys`, `aliases`, `excludedModels`, `payload` and `routing.weights` stay file-only.
- **Admin page** (`/dashboard/admin`, admin or manager key): a full-width web page with usage per API key, endpoint, model, account and harness (daily chart, errors, latency), one row per `asx <harness>` session (harness, profile, host, directory, requests, tokens, state, revoke), recent requests filterable by key, endpoint, status and session, and API key management for admins: create (the key is shown once), rename, change role, revoke. It refuses changes that would leave no admin key, or no key at all on an exposed gateway. Requests are attributed to the inbound key and endpoint from this version on; older rows show as "No key / not tracked".
- **Stats**: `GET /api/stats/summary` and `GET /api/stats/requests` roll up per-request tokens from `~/Library/Application Support/asx/stats.sqlite`. While the gateway runs it is the only process that opens this file (the vault bind mount shares no file locks with the host); `asx usage` reads and writes its cache and history through `/api/usage/cache`, `/api/usage/snapshot` and `/api/usage/history`.

## 🔌 Gateway API

The gateway serves the same client-facing inference surface as CLIProxyAPI, plus asx's own Cursor / Devin backends. Any OpenAI, Anthropic or Gemini client can point at `http://127.0.0.1:8080`.

- **Chat**: `/v1/chat/completions`, `/v1/completions`, `/v1/messages` (+ `count_tokens`), `/v1/responses` (+ `compact`, and a websocket on `GET /v1/responses`), Gemini `:generateContent` / `:streamGenerateContent` / `:countTokens`, and the Codex `chatgpt_base_url` aliases `/backend-api/codex/*`.
- **Models**: `GET /v1/models` answers in OpenAI, Anthropic (`anthropic-version` header or `claude-cli` UA), Codex catalog (`?client_version=`) or Grok Shell shape. Gemini clients use `GET /v1beta/models[/{m}]`.
- **Model names**: `$profile $name` virtual ids, bare model ids, `account/model`, and CLIProxyAPI thinking suffixes such as `gpt-5.5(high)` or `claude-sonnet-5(8192)`. An id nothing resolves returns `model_not_found`; it is not silently sent to a default account. Inside an `asx <harness>` session, subagents that ask for a bare id or a Claude slot alias (`haiku`/`sonnet`/`opus`) prefer the account the session is on (a bare id only when that account serves it; see ARCHITECTURE.md).
- **Admin**: `/api/admin/overview` (usage by key, endpoint, model, account, harness), `/api/admin/requests`, `/api/admin/sessions` (+ `POST /:id/revoke`), `/api/admin/keys` (GET; POST, PATCH/DELETE `/:id` admin only); `POST /api/sessions` / `DELETE /api/sessions/:id` issue and end launch tokens. Manager key or above.
- **Media**: `/v1/images/generations|edits` (gpt-image on Codex, grok-imagine on xAI), `/v1/videos*` (xAI), `/v1beta/interactions` (Gemini API-key accounts), and `/v1/realtime*` / `/v1/live*` (Codex realtime, with `ek_` client secrets).
- **Compaction**: Codex compacts natively. Every other backend summarizes locally into a `compaction` item that later turns expand back. Summaries compacted by CLIProxyAPI are read too.

Optional settings live in `~/Library/Application Support/asx/gateway.json`. The gateway re-reads the file within a second of a change, and every key defaults to the behavior above:

```jsonc
{
  "apiKeys": ["my-secret", { "key": "laptop-key", "scope": "manager" }], // Bearer / x-api-key / x-goog-api-key / ?key=; a bare string = admin
  "server": { "publishHost": "127.0.0.1" }, // where `asx start` publishes the vault port; off loopback needs apiKeys
  "routing": { "strategy": "round-robin", "sessionAffinity": { "enabled": true } },
  "retry": { "requestRetry": 1 },      // extra rounds over the accounts serving a bare model
  "streaming": { "keepaliveSeconds": 15 },
  "aliases": { "fast": ["gpt-5.5", "claude-sonnet-5"] },
  "excludedModels": { "*": ["*-preview"] },
  "payload": { "override": [{ "models": [{ "name": "claude-*" }], "params": { "max_tokens": 32000 } }] },
  "menubar": { "accounts": ["ed.claude", "pg"] }, // icon bars; unset = every account
  "dashboard": { "accountOrder": ["pg", "ed.claude"] } // account list order (dashboard drag); unset = alphabetical
}
```

With `apiKeys` set, `asx usage`, the menubar and the dashboard send a key automatically (the first admin key, or the one from `asx remote set`). `/healthz` stays open. Keys have a role: `admin` can do everything, `manager` everything except creating, changing or revoking API keys; both can also call the model APIs. Harnesses don't get these keys: every `asx <harness>` launch asks the gateway for its own **session token** (`POST /api/sessions`), injects it instead, and ends it when the harness exits (tokens of crashed launches expire after 7 days unused; deleting the issuing key ends them too). Against a gateway that predates session tokens, the CLI key is injected as before. A session token reaches the model APIs only, and every request it makes is recorded under that session (admin page → Sessions). See [docs/INFERENCE_SUPERSET_PLAN.md](docs/INFERENCE_SUPERSET_PLAN.md) for the full design.

### Remote gateway

Run the stack on one machine and use it from others:

1. **Server:** add `apiKeys` and set `server.publishHost` (e.g. your Tailscale IP, or `0.0.0.0` behind a firewall), then `asx start`. With a non-loopback host and no key, `asx start` refuses and the gateway answers 503. An exposed gateway sends no CORS `*`. Exposure is detected only from `publishHost`: when a reverse proxy on the same machine forwards to the loopback port, set `apiKeys` yourself. Admin requests (writes, `/api/admin/*`, `/api/login`) refuse browser requests from another origin in every mode; `X-Forwarded-Host` counts only when keys are set, and without keys admin paths answer only a loopback `Host`. Put TLS in front (`tailscale serve`, Caddy): keep SSE unbuffered, allow the WebSocket upgrade on `/v1/responses`, `/v1/realtime` and `/api/login`, and keep long timeouts.
2. **Client:** `asx remote set https://asx.example.ts.net --key <key>` (or `ASX_GATEWAY_URL` / `ASX_GATEWAY_KEY`), or in the menubar app **Settings → Gateway**: enter the URL and key, **Test**, then **Save and connect** (**Use local** switches back). The menubar writes the same `client.json`; when the gateway it points at is down, its offline page offers the same fields and a way back to the local vault. The client then never starts Docker: `asx <harness>` takes its models from `GET /api/launch-plan`, `asx list` / `asx usage` read the gateway's registry and usage, and the menubar follows the same target. `asx start`, `stop`, `vault …` stay on the server.
3. **Accounts:** the gateway is the only writer of `accounts.json` and vault credentials, in local and remote mode alike. `asx login` runs the provider's login CLI on the server in a PTY streamed to your terminal over `WS /api/login` (keystrokes, arrows and Ctrl-C pass through); API keys and `--long-lived` tokens go to `PUT /api/accounts/<name>/credential`. `rename` / `remove` call the account API, and token refresh happens only in the gateway.

## 📋 Commands

| Command | Description |
|---------|-------------|
| `asx start` / `asx stop` / `asx restart` / `asx status` | Start, stop, restart, or check the full stack (Docker vault + gateway + macOS menubar app). `status` also reports menubar state. |
| `asx claude` / `asx codex` / `asx agy` / `asx grok` / `asx pi` / `asx cursor` / `asx devin` | Launch the host harness with LLM endpoints pointed at the gateway. Extra args are forwarded. `asx cursor` uses `agent-local` and installs it on first launch if missing. |
| `asx list [provider] [-d/-v/-s]` | List stored accounts in a compact table, sorted by account alias. `-d/--debug` shows vault credential presence (never content). `-v/--vault` shows the Linux username. `-s/--system` shows the Active marker. |
| `asx usage [provider]` | Live quota bars with window-pace shading per account, sorted by alias (was `asx list -u`). |
| `asx usage -c` | Compact usage: one line per account, windows side by side with narrow bars (same pace shading). |
| `asx usage live [provider] [-i <minutes>] [--full] [--no-chart] [--from <when>]` | Full-screen view that refetches every 5 minutes (countdown in the header; `r` refresh now, `q` quit): compact usage lines with the usage chart below, sized to the terminal. `--full` shows the table instead. |
| `asx usage history [--account] [--window] [--from] [--to] [--limit]` | Recorded quota snapshots (newest first). `--from/--to` take `14d`/`24h`/`2w`, an ISO date, or an epoch. |
| `asx usage chart [--account] [--window] [--from] [--to] [--width] [--height]` | Terminal line chart: x = time, y = usage %, one line per account (default: last 2 days, weekly-ish window per account). |
| `asx login [provider] [name] [--long-lived] [--vault-user <username>]` | Login and store a profile in the Docker vault (default). `--long-lived` stores a pasted Claude token; `--vault-user` sets a custom Linux username. |
| `asx remote set <url> [--key <k>]` / `asx remote status` / `asx remote clear` | Point this client at a remote gateway, show the current target, or go back to the local Docker vault. |
| `asx rename <from> <to>` | Rename an account. |
| `asx remove [provider] <name>` (alias: `rm`) | Remove a stored account. |

## 🛠 Supported Providers

| Provider     | Identifier           | Auth                                                                                  | Usage                                  |
|--------------|----------------------|---------------------------------------------------------------------------------------|----------------------------------------|
| Claude Code  | `claude`             | Vault `claude auth login`; optional long-lived `CLAUDE_CODE_OAUTH_TOKEN` | 5h / 7d bars                           |
| Codex        | `codex`              | Vault `codex login --device-auth`        | Plan windows (Plus 5h+7d, Pro 7d)      |
| Grok / xAI   | `grok` (alias: `xai`) | Vault `grok login`                      | Weekly pool + monthly allowance        |
| Z.AI         | `zai`                | API key via `asx login zai` prompt (stored in the vault)                              | Token quota via monitor API            |
| Cursor       | `cursor`             | Vault `cursor-agent login`; usage-summary quota API                                 | Total / auto / API bars                |
| Pi           | `pi`                 | In-TUI `/login` in `asx vault shell`, or `PI_AUTH_JSON`             | Account label only (no quota API)      |
| Antigravity  | `agy` (alias: `gemini`) | Vault `agy` interactive TUI (Google OAuth) or API key prompt | Session + Claude quota pools (Code Assist `retrieveUserQuota`) |
| Devin        | `devin`              | Vault `devin auth login` | Daily / weekly quota windows   |

More providers can be added easily via the adapter pattern.

## 🔐 How It Works

### Vault Profiles

- A **vault profile** is created with `asx login`. It owns an isolated Linux user inside the Docker credential vault (`/home/<user>` in the `asx-vault` container), where the provider-native credential lives. Nothing is stored on the host — host keychains, config files, and env vars are never read.
- There is no host credential mirror and no sharing control for sessions/skills/agents/hooks/settings. Launch uses a scratch harness home and the gateway; leftover `share` / `profileType` values on old account records are ignored.
- Recreating the vault image wipes `/etc/passwd` while `/home/*` persists — `asx start` reprovisions every known vault Linux user before the gateway serves traffic, and restarts the gateway when `asx-gateway.mjs` is newer than the running process.
- Re-running `asx login` for an existing name upgrades that account to a vault profile.
- Provider *native* state (used when you run the tool directly inside the vault container):
  - Claude: container `~/.claude/.credentials.json`.
  - Codex: container `~/.codex/auth.json`.
  - Grok: container `~/.grok/credentials.json`.
  - Cursor: container `~/.config/cursor/auth.json`.
  - Devin: container `~/.local/share/devin/credentials.toml`.
  - Antigravity: container `~/.gemini/antigravity-cli/antigravity-oauth-token` (OAuth) 또는 `~/.gemini/oauth_creds.json` (API key).
  - Pi: container credential injected via `PI_AUTH_JSON`.
  - ZAI: no native agent state; asx stores the API key in the vault.
- `list -s` shows the Active marker for the selected account.

### Login And Execution

- `asx login <provider> [name]` always logs in through the Docker vault: it ensures the vault is running, creates an isolated Linux user (or `--vault-user <username>`), and runs the provider's native login inside the container (`docker exec -it`). Docker must be running (`asx start`).
- `asx login claude [name] --long-lived` skips the OAuth flow: paste a long-lived token (or set `ASX_CLAUDE_CODE_OAUTH_TOKEN`) and it is stored in the vault.
- `asx login zai [name]` asks for an API key (or reads `ASX_ZAI_API_KEY`), validates it with `GET https://api.z.ai/api/coding/paas/v4/models`, then stores it in the vault.
- Providers without an in-vault login binary (e.g. `pi`, which only supports interactive `/login`) print guidance: finish login via `asx vault shell <user>`, then re-run `asx login` to capture the credential.
- `asx [harness]` (e.g. `asx claude`, `asx codex`) ensures the gateway is running, injects the gateway endpoint into a temp config/env, and spawns the host agent binary pointed at it. Extra args are forwarded; `-b/--bypass` injects full-access flags.
- `list -s` shows the Active marker; `list -d` shows vault credential status (presence + size, never content).

## 🖥️ Development

```bash
npm run dev          # vite-node src/cli.ts
npm run build        # tsc --noEmit + Vite CLI/gateway/dashboard bundles
npm test             # vitest run
```

Live harness × backend matrix (needs a running gateway and vault accounts):

```bash
node dist/cli.js start
node scripts/live-matrix.mjs
```

Latest measured result: [docs/MATRIX_LIVE_REPORT.md](docs/MATRIX_LIVE_REPORT.md) (5 harnesses × 6 backends, 66/66).

CLIProxyAPI surface check and real-harness verification (tool-writing task per harness, `--auth` repeats it with inbound keys on):

```bash
node scripts/compat-check.mjs [--with-media]
npx vite-node scripts/verify-superset-harnesses.mjs [--auth]
```

Developer guides: [Architecture](ARCHITECTURE.md) · [Proxy protocol](docs/PROXY_PROTOCOL.md) · [Adding an Agent or Provider](docs/ADDING_AGENT_OR_PROVIDER.md) · [Provider implementations](docs/providers/README.md) · [Capability matrix](docs/PROVIDER_MATRIX.md)

Experimental macOS desktop launch: `asx codex --desktop` starts an installed
`Codex.app` from `/Applications` or `~/Applications` with the gateway environment
and a separate Electron user-data directory for each launch. The terminal stays
attached until the app exits, then removes that directory and ends the gateway
session. Tokens are inherited through the process environment, not command arguments.
This path still needs a real-app connection and shutdown check before release.
Claude Desktop, CLI desktop launchers, and `--desktop --bypass` are not supported.

Release:

```bash
gh workflow run "Publish Release" -f version=0.1.0
```

## 📄 License

MIT

---

Made with ❤️ for people who live in multiple LLM accounts. 
