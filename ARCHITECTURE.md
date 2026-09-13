# Architecture

ASX is a small CLI that separates credential ownership (Docker vault + per-profile homes) from agent execution (host CLIs pointed at the gateway).

The core paths are:

```mermaid
flowchart LR
  Login["asx login<br/>vault stdio proxy (default)<br/>or --host native"]
  VaultStore["ASX vault store<br/>0600 profile credential"]
  Dashboard["Dashboard<br/>per-window quota bars"]
  Harness["asx [harness]<br/>host agent binary"]
  Gateway["ASX gateway<br/>wire adapters"]
  Upstream["Provider upstream"]

  Login --> VaultStore --> Dashboard
  VaultStore --> Gateway
  Harness --> Gateway --> Upstream
```

## Core Terms

```text
Provider
  A credential/backend family such as claude, codex, grok, cursor, or devin.

Profile
  One named ASX account under a provider.
  Stored as: provider + name + profile home credential + metadata.

Harness
  A host coding CLI launched by `asx [harness]` with its LLM
  endpoints pointed at the gateway (claude, codex, agy, grok, pi).

Backend
  The upstream provider that receives the final model request.
```

Provider and profile are related like this:

```mermaid
flowchart TD
  Codex["Provider: codex"]
  CodexPersonal["Profile: personal.codex"]
  CodexWork["Profile: work.codex"]

  Zai["Provider: zai"]
  ZaiPersonal["Profile: personal.zai"]

  Claude["Provider: claude"]
  ClaudePersonal["Profile: personal.claude"]
  ClaudeMax["Profile: max.claude"]

  Codex --> CodexPersonal
  Codex --> CodexWork
  Zai --> ZaiPersonal
  Claude --> ClaudePersonal
  Claude --> ClaudeMax
```

## Main Layers

### CLI

`src/cli.ts` owns command parsing and user-facing flows.

Main commands:

- `load`: snapshot the current native provider credential into ASX.
- `login`: run a provider login flow inside the Docker vault by default (`--host` for native host login) and store the result.
- `switch`: write a stored credential back to the provider's native location.
- `list` / `ls`: compact account table, with live quota bars via `-u`.
- `start` / `stop` / `status`: manage the Docker vault + gateway stack.
- `vault`: manage Linux users inside the vault container.
- `dashboard` / `desktop`: open the web dashboard / launch the macOS menubar app.
- `asx [harness]`: launch a host coding CLI pointed at the gateway.

The CLI does orchestration only. Provider-specific credential rules live in provider adapters.

### Storage

ASX keeps secrets and metadata separate.

- `src/storage/profile-home.ts` maps `(provider, name)` profiles to a stable profile home and native auth filename.
- `src/storage/secure-store.ts` stores credentials as `0600` files, except Claude on macOS where the profile-specific Keychain service is the source of truth. Credential lookup, ownership checks, and generation safety are documented in [Claude Credential Security](./docs/CLAUDE_CREDENTIAL_SECURITY.md).
- `src/storage/account-store.ts` stores account metadata, labels, email, profile type, and active markers.
- `src/docker/` owns the vault container: per-user Linux homes, credential capture paths, and the gateway server lifecycle.

The full on-disk profile structure:

```mermaid
flowchart TD
  Config["ASX config dir<br/>macOS: ~/Library/Application Support/asx"]
  Accounts["accounts.json<br/>provider, name, label, email, profileType, share, addedAt"]
  Active[".active.json<br/>provider -> active profile name"]
  Profiles["profiles/"]

  subgraph ProfileHomeDir["profile home: profiles/&lt;provider&gt;-&lt;name&gt;/ (0700)"]
    Credential["native auth file<br/>0600 credential (auth.json / .credentials.json / credential)"]
  end

  SystemHome["provider system home<br/>~/.claude ~/.codex ~/.grok ...<br/>(system profiles run here directly)"]
  Keychain["Claude macOS exception<br/>Keychain: Claude Code-credentials-&lt;sha256(home)[:8]&gt;"]
  VaultUser["vault container user<br/>/home/&lt;user&gt; (isolated login)"]

  Config --> Accounts
  Config --> Active
  Config --> Profiles
  Profiles --> ProfileHomeDir
  Accounts -- "profileType: system" --> SystemHome
  Accounts -- "profileType: isolated" --> ProfileHomeDir
  Accounts -- "profileType: vault" --> VaultUser
  VaultUser -- "captured credential" --> ProfileHomeDir
  Credential -. "claude on macOS lives in" .-> Keychain
```

Credential files are named like the native CLI expects:

```text
claude -> .credentials.json
codex  -> auth.json
grok   -> auth.json
pi     -> auth.json
agy    -> oauth_creds.json
other  -> credential
```

Profile homes live under the platform ASX config directory:

```text
macOS:   ~/Library/Application Support/asx/profiles/
Linux:   ~/.config/asx/profiles/
Windows: %APPDATA%/asx/profiles/
```

There is no `vault.json`, migration layer, or `/tmp` credential copy in the current storage model. Claude on macOS is the exception to file storage: ASX uses Claude Code's profile-specific Keychain service.

### System Profiles vs Isolated Profiles

ASX has three profile types:

- **system profile**: registered by `asx load`; uses the provider's normal user-level home path.
- **isolated profile**: created by `asx login --host`; uses an ASX-owned profile home.
- **vault profile**: created by `asx login` (default); the native login runs inside the Docker vault container under an isolated Linux user with stdio proxied to the terminal.

Provider-native state is what the original tool reads when it runs normally without ASX.

```mermaid
flowchart TD
  ProfileHome["ASX profile home<br/>native auth file or hashed Keychain key"]

  ClaudeNative["Claude native state<br/>macOS Keychain or .credentials.json"]
  CodexNative["Codex native state<br/>~/.codex/auth.json"]
  GrokNative["Grok native state<br/>~/.grok/auth.json"]
  ZaiNative["ZAI<br/>no native agent state"]

  ProfileHome -- "switch claude" --> ClaudeNative
  ProfileHome -- "switch codex" --> CodexNative
  ProfileHome -- "switch grok" --> GrokNative
  ProfileHome -- "switch zai updates ASX marker/env only" --> ZaiNative

  ClaudeNative -- "load registers system profile" --> ProfileHome
  CodexNative -- "load registers system profile" --> ProfileHome
  GrokNative -- "load registers system profile" --> ProfileHome
  ZaiNative -- "login API key" --> ProfileHome
```

`asx login` captures into a vault profile by default (native login inside the vault container); `asx login --host` uses an isolated profile home instead. `asx switch` is the only command that writes a stored profile back to provider-native state.

### Provider Adapters

Provider adapters implement `ProviderAdapter` from `src/providers/base.ts`.

Common responsibilities:

- `loadCurrent(name)`: read the live provider credential and store it in ASX.
- `switchTo(name)`: make a stored profile active for normal native provider use.
- `getCurrentCredential()`: read the live provider credential for `list` matching.
- `getUsage(name)`: return displayable quota text (`used X% - resets ...` bars).
- `getQuotas(name)`: return structured quota windows (label, used, limit, resetsAt, real windowStart) for the dashboard.
- `refresh(name)`: rotate expiring stored credentials when the provider supports it.
- `login(name)`: handle providers with no native CLI login, such as ZAI API keys.
- `getLoginCommand()`: return a native login command for providers with native auth.

Current provider mapping:

- `claude`: `src/providers/claude-code.ts`
- `codex`: `src/providers/codex.ts`
- `grok`: `src/providers/key-adapter.ts`
- `zai`: `src/providers/key-adapter.ts`
- `cursor`: `src/providers/cursor.ts`
- `pi`: `src/providers/pi.ts`
- `agy` (+`gemini` alias): `src/providers/agy.ts`
- `devin`: `src/providers/devin.ts`

## Credential Flows

`asx login` runs the native login inside the Docker vault container by default (`docker exec -it` under an isolated Linux user, stdio-proxied), then captures the provider's credential file into a vault profile. `asx login --host` keeps the legacy flow: native login on the host into an isolated profile home.

### Claude

Vault login runs `claude auth login` in the container; host login (`--host`) sets `CLAUDE_CONFIG_DIR` to the profile home first. On macOS, Claude stores OAuth credentials in the Keychain service `Claude Code-credentials-<sha256(CLAUDE_CONFIG_DIR)[:8]>`; on Linux/Windows, it uses `.credentials.json`. If the target profile is current in system, ASX does not override `CLAUDE_CONFIG_DIR`.

Normal Claude profiles store access/refresh credentials in the provider-native store: macOS Keychain for Claude Code, `.credentials.json` on Linux/Windows. Claude long-lived profiles (host-only `asx login claude --long-lived`) store a wrapper containing `CLAUDE_CODE_OAUTH_TOKEN`.

Profile homes are stable, so concurrent Claude sessions for the same ASX profile share Claude's own credential file.

### Codex

Codex reads and writes `auth.json` under `CODEX_HOME`.

ASX snapshots the current `auth.json` into the profile home. The profile home doubles as `CODEX_HOME` for native refresh flows, so refreshed tokens persist in place.

### Grok

Grok native login runs `grok login`.

ASX snapshots the full `auth.json` under `GROK_HOME` or `~/.grok` into the profile home, preserving the issuer wrapper. `switch` writes the stored Grok auth back to `auth.json`.

For usage and proxy calls, ASX extracts the bearer token from either the full Grok auth wrapper or a bare token.

### Cursor

Cursor credentials come from `cursor-agent login` (vault by default). ASX snapshots the CLI `auth.json` (access token + email). Quota comes from the dashboard `usage-summary` endpoint, synthesized into the same session cookie the official client uses.

### Devin

Devin credentials live in `$XDG_DATA_HOME/devin/credentials.toml` (default `~/.local/share/devin/credentials.toml`) holding a `windsurf_api_key` session token. Quota comes from the Connect-RPC `SeatManagementService/GetUserStatus` method with a metadata wrapper (daily/weekly remaining percents + resets).

### Antigravity (agy)

Antigravity credentials live in `~/.gemini/oauth_creds.json` (macOS Keychain or `GEMINI_API_KEY` also work). There is no scriptable login subcommand: vault login drives the interactive `agy` TUI and captures the file after exit; host API-key setup goes through the adapter prompt.

### Pi

Pi credentials live in `$PI_CODING_AGENT_DIR/auth.json` (default `~/.pi/agent/auth.json`) as a multi-provider map. There is no non-interactive login: vault login drives the `pi` TUI (complete `/login`, then exit) and captures the file; host setup pastes `PI_AUTH_JSON` or loads after `/login`.

### ZAI

ZAI has no native agent login in ASX. `asx login zai` asks for an API key, verifies it with:

```text
GET https://api.z.ai/api/coding/paas/v4/models
```

Then it stores the key in the profile home.

`asx load zai` can also read `ZAI_API_KEY` or `ZAI_KEY` from the environment.

`asx list zai -u` reads 5-hour quota from:

```text
GET https://api.z.ai/api/monitor/usage/quota/limit
```

ZAI `switch` cannot write to a native agent config because ASX does not manage a ZAI native agent. It updates ASX's active marker and exposes `ZAI_API_KEY` inside the current process.

## Gateway + Harness Launch

`asx start` brings up the Docker vault container, which hosts the ASX gateway
(`src/gateway/server.ts`) on 127.0.0.1:8080. The gateway serves the dashboard,
per-account quota (`/api/usage`), virtual models (`/v1/models`), and proxied
inference for launched harnesses.

`asx [harness]` (claude, codex, agy, grok, pi) ensures the gateway is running,
injects the gateway endpoint into a temp config/env (`src/proxy/inject.ts`),
and spawns the **host** agent binary pointed at it. Extra args are forwarded;
`-b/--bypass` injects full-access flags. Coding UX is never exec'd into the
vault — only `asx login` runs there.

```mermaid
flowchart LR
  Cmd["asx codex"]
  Ensure["ensure gateway running"]
  Inject["inject gateway endpoint<br/>temp config + env"]
  Agent["host codex CLI"]
  Gateway["ASX gateway<br/>wire adapters"]
  Upstream["provider upstream"]

  Cmd --> Ensure --> Inject --> Agent --> Gateway --> Upstream
```

Provider home env vars (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`,
`XDG_DATA_HOME`, ...) select where a native CLI reads its config. ASX uses
them for `--host` login isolation; `asx switch` writes directly to the
provider's normal home instead.

### Dashboard Quota

`/api/usage` returns one row per account with one view per quota window
(label, used percent, elapsed percent, reset label, pace note). Adapters
that implement `getQuotas()` supply labeled windows with real window starts;
others fall back to parsing `getUsage()` text. Rows render one bar per window
with the same encoding as the CLI: used fill in level colors, elapsed-window
shading, and a dimmed over-pace segment.

The legacy `share` metadata field is retained in account records but currently
has no effect on launch flows.

## ASX Proxy

ASX Proxy is the wire-conversion layer hosted by the gateway. Launched harnesses send provider-native requests to it; it converts them to COMMON requests, calls the backend upstream, and streams COMMON events back framed for the agent. Stored backend credentials never leave the gateway.

The proxy shape is:

```mermaid
flowchart LR
  Agent["native agent"]
  AgentAdapter["agent adapter"]
  CommonReq["COMMON request"]
  BackendAdapter["backend adapter"]
  Upstream["provider upstream"]
  CommonEvents["COMMON events"]

  Agent -- "provider-native request" --> AgentAdapter
  AgentAdapter --> CommonReq --> BackendAdapter
  BackendAdapter -- "upstream provider request" --> Upstream
  Upstream -- "upstream stream" --> BackendAdapter
  BackendAdapter --> CommonEvents --> AgentAdapter
  AgentAdapter -- "provider-native response stream" --> Agent
```

Files:

- `src/gateway/server.ts`: gateway HTTP server, dashboard, quota, and inference routing.
- `src/proxy/server.ts`: proxy request handling and routing.
- `src/proxy/types.ts`: COMMON request, response, and adapter contracts.
- `src/proxy/inject.ts`: writes temp config/env so launched harnesses point at the gateway.
- `src/proxy/models.ts`: backend model choices shown to the launched agent.
- `src/proxy/adapters/*`: agent/backend wire adapters.

`GET /models` and `GET /v1/models` return the backend model choices. This lets Codex and Grok display backend-specific model choices during cross-provider runs.

### Agent Injection Details

Each agent needs a different mechanism to (a) point at the proxy and (b) show backend
models in its own picker:

- **Codex**: a scratch `CODEX_HOME/config.toml` forces `model_provider = "asx-proxy"`
  (`wire_api = "responses"`), plus a `models.json` catalog referenced by
  `model_catalog_json`. Codex 0.142.x requires the full `ModelInfo` shape
  (`slug`/`display_name`/`truncation_policy`/...) or its `/model` picker degrades.
- **Claude**: `ANTHROPIC_BASE_URL` points at the proxy. Claude Code hardcodes its four
  model slots (Opus/Sonnet/Haiku/Fable) and gateway discovery can only *append* to them,
  so instead the backend models are remapped onto the built-in slots via
  `ANTHROPIC_DEFAULT_<SLOT>_MODEL{,_NAME,_DESCRIPTION}` — the picker then shows only
  backend models with real names. At most four backend models are shown.
- **Grok**: a scratch `GROK_HOME/config.toml` with one `[model."<id>"]` entry per backend
  model (grok appends `/chat/completions` to `base_url`), a dummy `api_key` so headless
  `grok -p` skips login, and `permission_mode = "always-approve"`.

### Proxy Adapter Composition

```mermaid
flowchart LR
  subgraph Agents["Agent adapters"]
    CodexAgent["codex<br/>Responses API"]
    ClaudeAgent["claude<br/>Anthropic Messages API"]
    GrokAgent["grok<br/>Chat Completions API"]
  end

  Common["COMMON request/events"]

  subgraph Backends["Backend adapters"]
    CodexBackend["codex<br/>ChatGPT Codex Responses API"]
    ClaudeBackend["claude<br/>Anthropic Messages API"]
    GrokBackend["grok<br/>Grok CLI cloud API"]
    ZaiBackend["zai<br/>ZAI Chat Completions API"]
  end

  CodexAgent --> Common
  ClaudeAgent --> Common
  GrokAgent --> Common
  Common --> CodexBackend
  Common --> ClaudeBackend
  Common --> GrokBackend
  Common --> ZaiBackend
```

`zai` is backend-only because ASX does not launch a native ZAI agent.

### Codex Namespace Tools (Multi-Agent)

Codex ships its multi-agent tools as a *namespace group* on the Responses wire, and dispatches
replies on a `{name, namespace}` pair — not a flat name:

```jsonc
// request tool def (codex -> proxy)
{ "type": "namespace", "name": "multi_agent_v1",
  "tools": [ { "type": "function", "name": "spawn_agent", ... }, ... ] }

// expected reply item (proxy -> codex)
{ "type": "function_call", "name": "spawn_agent", "namespace": "multi_agent_v1", ... }
```

A flat `function_call` named `multi_agent_v1` fails codex's tool registry lookup with
`unsupported call: multi_agent_v1`. Other backends only understand flat function tools
(and Anthropic tool names forbid `.`), so the codex agent adapter:

- flattens each namespace member to `${namespace}__${name}` in the COMMON tool defs and
  records the namespace list on `CommonRequest.toolNamespaces` (threaded to `StreamCtx`);
- re-flattens replayed namespaced `function_call` history items the same way, so a
  multi-turn session matches the defs the backend saw;
- splits flat names back into `{name, namespace}` on response items — but only under a
  namespace the request actually declared, because MCP tool names legitimately contain `__`.

### Backend Adapter Constraints

- `claude`: extended thinking is force-disabled for cross-provider agents — they cannot
  store Anthropic thinking blocks + signatures, and replaying a tool-use turn without them
  is a hard 400. `temperature`/`top_p`/`top_k` are never sent (newer models reject them).
  Auth is the OAuth Bearer token with the `claude-code` beta headers.
- `codex`: speaks the ChatGPT `backend-api/codex/responses` contract (stream-only; the
  server accumulates when the agent asked for non-stream).
- `zai`: a 200 response whose body carries an overload code (e.g. `1305`) is treated as
  retryable via `isRetryable`.

### Proxy Robustness

- Upstream calls retry transient failures (network errors, 408/429/5xx, provider
  `isRetryable` body signals) with exponential backoff + jitter; auth/bad-request class
  statuses (400/401/403/404/...) never retry.
- Streaming tool-call fragments (`tool_call_delta`) are accumulated per index and emitted
  as complete `tool_call` events at stream end, so agent adapters only frame whole calls.
- Mid-stream upstream failures never surface as a 500: partial SSE may already be written,
  so the proxy flushes accumulated tool calls, appends the error as SSE text, and closes
  with a clean `done` event. Client disconnects cancel the upstream read.
- OK upstream streams without an `event-stream` content type are passed through untouched
  (only providers with body-level retry signals get a 200-body inspection).

## Adding a Provider

For credential management:

1. Add a `ProviderAdapter` implementation in `src/providers`.
2. Register it in `src/providers/index.ts`.
3. Add an `AGENT_SPEC` entry in `src/cli.ts` when the provider has a native CLI home (used for `--host` login isolation).
4. Add focused tests for load, login, switch, usage, quotas, or refresh behavior.

For vault login support (default `asx login` path):

1. Map the container login argv in `vaultLoginCommand()` in `src/cli.ts`.
2. Map the container credential path in `getProviderCredPath()` (`src/docker/credentials.ts`).
3. Add an install recipe in `src/engine/harness-install.ts` (npm package or curl installer) so the auth CLI exists in the vault image.

For proxy backend support:

1. Add a backend adapter in `src/proxy/adapters`.
2. Register it in `src/proxy/adapters/index.ts`.
3. Add default model choices in `src/proxy/models.ts`.
4. Add adapter tests and, if needed, injection/server tests.

For a new native agent frontend:

1. Add an agent adapter in `src/proxy/adapters`.
2. Register it in `src/proxy/adapters/index.ts`.
3. Add a harness id in `src/cli-surface.ts` so `asx [harness]` launches it.
4. Add injection support in `src/proxy/inject.ts`.

Keep provider behavior local to the provider or proxy adapter. Avoid adding provider-specific branches to shared CLI flow unless the provider really has a different lifecycle.
