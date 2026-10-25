# Architecture

ASX is a small CLI that separates credential ownership (Docker vault + per-profile homes) from agent execution (host CLIs pointed at the gateway).

The core paths are:

```mermaid
flowchart LR
  Login["asx login<br/>vault stdio proxy"]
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
  endpoints pointed at the gateway (claude, codex, agy, grok, pi, cursor, devin).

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

- `login`: log in through the Docker credential vault and store the result as a vault profile.
- `list` / `ls`: compact account table, with live quota bars via `-u`.
- `start` / `stop` / `status`: manage the full stack (Docker vault + gateway + macOS menubar app; PID-tracked in `src/gateway/menubar.ts`).
- `vault`: manage Linux users inside the vault container.
- `asx [harness]`: launch a host coding CLI pointed at the gateway.

The CLI does orchestration only. Provider-specific credential rules live in provider adapters.

### Storage

ASX keeps secrets and metadata separate. The Docker vault container is the
single source of truth for credentials — host credential stores, the macOS
Keychain, host config files, and host env vars are never read.

- `src/providers/vault-credential.ts` resolves an account's credential from the
  vault container only (`readVaultAccountCredential`).
- `src/storage/account-store.ts` stores account metadata, labels, profile type, and active markers.
- `src/docker/` owns the vault container: per-user Linux homes, credential capture paths, and the gateway server lifecycle.

The full on-disk profile structure:

```mermaid
flowchart TD
  Config["ASX config dir<br/>macOS: ~/Library/Application Support/asx"]
  Accounts["accounts.json<br/>provider, name, label, profileType, addedAt"]
  Active[".active.json<br/>provider -> active profile name"]

  VaultUser["vault container user<br/>/home/&lt;user&gt; (isolated login)"]

  Config --> Accounts
  Config --> Active
  Accounts -- "profileType: vault" --> VaultUser
```

Credential files are named like the native CLI expects (inside the container):

```text
claude -> .claude/.credentials.json (fallback .claude.json)
codex  -> .codex/auth.json
grok   -> .grok/credentials.json (fallback auth.json)
cursor -> .config/cursor/auth.json (fallback .cursor/auth.json)
devin  -> .local/share/devin/credentials.toml
pi     -> .pi/credentials.json
agy    -> .gemini/antigravity-cli/antigravity-oauth-token (fallback .gemini/oauth_creds.json)
zai    -> .zai/credentials.json
other  -> .<provider>/credentials.json
```

There is no host credential mirror, no `vault.json`, no migration layer, and no `/tmp` credential copy in the current storage model.

### Request Stats (sqlite)

Per-request inference stats live in `<asx config>/stats.sqlite` (`node:sqlite`,
WAL mode), which is bind-mounted into the vault container — history survives
gateway restarts, container restarts, and image recreates.

- `requests`: one row per inference call — account, provider, real model,
  agent, stream flag, status (`ok`/`upstream_error`/`client_cancelled`/`error`),
  HTTP status, `input_tokens`, `output_tokens`, `cached_tokens` (cache-read
  input), `reasoning_tokens`, duration, error snippet.
- `counters`: all-time per-account rollups (powers `requestCount` in usage views).
- `quotas`: latest provider quota windows per account.
- Legacy `~/.asx/gateway-stats.json` is imported once on first open, then
  renamed to `gateway-stats.json.migrated`.

Token counts come from the upstream wire itself: backend SSE parsers emit
`usage` COMMON events (OpenAI `usage`, Responses `response.completed`,
Anthropic `message_start`/`message_delta`, Gemini `usageMetadata`), and the
same-family passthrough pipe sniffs the same shapes without touching bytes.
Cursor's HTTP/2 AgentService RPC and Devin's binary `GetChatMessage` expose
no token counts, so those rows record the request with zero tokens.

Read APIs (sqlite, WAL, bind-mounted into the vault):

- `GET /api/stats` — all-time per-account counters + last cached quotas
- `GET /api/stats/summary?days=7&account=&provider=&model=` — rollups + daily series
- `GET /api/stats/requests?limit=50&account=&provider=&model=&status=` — recent rows

`node:sqlite` prints an ExperimentalWarning; the gateway and Vitest hide that
line (`src/gateway/request-log.ts`, `vitest.setup.ts`).

### Vault Profiles

Current logins create a **vault profile**: an isolated Linux user inside the Docker credential vault that owns the credential. There is no host secure-store mirror. Launch does not symlink provider-home categories (sessions/skills/agents/hooks/settings) and does not keep a persistent host-side harness home.

Old account records may still carry leftover `profileType` or `share` fields; those values are ignored at launch. Re-run `asx login` to rewrite the account as vault. Accounts without a vault user (legacy system profiles) have no credential source — usage and refresh report "no stored credential".

A fresh vault image wipes `/etc/passwd` while `/home/*` persists in the
volume, so after a container recreate `ensureVaultRunning` calls
`reprovisionVaultUsers()` to recreate every known vault Linux user (with
home-dir ownership repair) before the gateway serves traffic.

Provider-native state is what the original tool reads when it runs normally without ASX.

```mermaid
flowchart TD
  VaultHome["Vault profile home<br/>/home/&lt;user&gt; in asx-vault (credential SSOT)"]

  ClaudeNative["Claude native state<br/>container .claude/.credentials.json"]
  CodexNative["Codex native state<br/>container .codex/auth.json"]
  GrokNative["Grok native state<br/>container .grok/credentials.json"]
  ZaiNative["ZAI<br/>container .zai/credentials.json"]
  CursorNative["Cursor<br/>container .config/cursor/auth.json"]
  DevinNative["Devin<br/>container .local/share/devin/credentials.toml"]

  VaultHome -- "gateway serves credential" --> ClaudeNative
  VaultHome -- "gateway serves credential" --> CodexNative
  VaultHome -- "gateway serves credential" --> GrokNative
  VaultHome -- "gateway serves credential" --> ZaiNative
  VaultHome -- "gateway serves credential" --> CursorNative
  VaultHome -- "gateway serves credential" --> DevinNative

  ClaudeNative -- "vault login captures container credential" --> VaultHome
  CodexNative -- "vault login captures container credential" --> VaultHome
  GrokNative -- "vault login captures container credential" --> VaultHome
  ZaiNative -- "login API key into vault" --> VaultHome
  CursorNative -- "vault login captures container credential" --> VaultHome
  DevinNative -- "vault login captures container credential" --> VaultHome
```

`asx login` captures into a vault profile (native login inside the vault container). Stored profiles are never written back to provider-native state.

### Provider Adapters

Provider adapters implement `ProviderAdapter` from `src/providers/base.ts`.

Common responsibilities:

- `getUsage(name)`: return displayable quota text (`used X% - resets ...` bars).
- `getQuotas(name)`: return structured quota windows (label, used, limit, resetsAt, real windowStart) for the dashboard.
- `refresh(name)`: rotate expiring stored credentials when the provider supports it (writes back to the vault container only).
- `login(name, label?, vaultUser?)`: handle providers with no native CLI login, such as ZAI API keys (writes straight into the vault container).
- `getLoginCommand()`: return a native login command for providers with native auth (executed inside the vault container).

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

`asx login` runs the native login inside the Docker vault container (`docker exec -it` under an isolated Linux user, stdio-proxied), then captures the provider's credential file into a vault profile.

### Claude

`asx login claude` runs `claude auth login` inside the vault container as the profile's isolated Linux user. The captured credential stays in the container — there is no host copy.

Claude long-lived profiles (`--long-lived`) store a pasted-token wrapper containing `CLAUDE_CODE_OAUTH_TOKEN` in the vault instead of OAuth tokens.

### Codex

Codex reads and writes `auth.json` under `CODEX_HOME` (inside the container).

`asx login codex` runs the native login inside the vault container as the profile's Linux user; the captured `auth.json` stays in the container — there is no host copy.

### Grok

`asx login grok` runs `grok login` inside the vault container as the profile's Linux user.

ASX captures the full auth file into the vault, preserving the issuer wrapper.

For usage and proxy calls, ASX extracts the bearer token from either the full Grok auth wrapper or a bare token.

### Devin

Devin credentials live in the container at `/home/<user>/.local/share/devin/credentials.toml` holding a `windsurf_api_key` session token. Quota comes from the Connect-RPC `SeatManagementService/GetUserStatus` method with a metadata wrapper (daily/weekly remaining percents + resets).

### Antigravity (agy)

Antigravity credentials live in the container at `/home/<user>/.gemini/antigravity-cli/antigravity-oauth-token` (the CLI file token storage — no keyring/D-Bus in the vault) or `/home/<user>/.gemini/oauth_creds.json` (API key written by `asx login`). `asx login agy` runs bare `agy` interactively — the TUI shows a login selector (Google OAuth / Google Cloud project) when unauthenticated; there is no `agy auth login` subcommand. The OAuth flow prints a URL and accepts a pasted code, so no browser is needed inside the container.

OAuth credentials route inference to the Code Assist `v1internal` surface (`daily-cloudcode-pa.googleapis.com`) with a `{project, model, userAgent, requestId, request}` envelope and an Antigravity `User-Agent`; API keys use the public `generativelanguage.googleapis.com/v1beta` surface instead. Quota comes from `v1internal:retrieveUserQuota`, pooled into `Session` (gemini models) and `Claude` (non-Gemini) shared pools. See `docs/providers/agy.md`.

### Pi

Pi credentials live in the container as a multi-provider map (injected via `PI_AUTH_JSON`). There is no non-interactive login: finish `/login` in `asx vault shell <user>`, then re-run `asx login pi` to capture, or paste `PI_AUTH_JSON`.

### ZAI

ZAI has no native agent login in ASX. `asx login zai` asks for an API key, verifies it with:

```text
GET https://api.z.ai/api/coding/paas/v4/models
```

Then it stores the key in the vault container (no host copy).

`ASX_ZAI_API_KEY` is also accepted instead of the interactive prompt.

`asx list zai -u` reads 5-hour quota from:

```text
GET https://api.z.ai/api/monitor/usage/quota/limit
```

ZAI has no native agent state; the gateway serves the vault-stored key and marks the account active.

### Cursor

Cursor is vault-only. Host IDE `state.vscdb`, host `~/.cursor/auth.json`, and
the macOS Keychain are never read.

`asx login cursor` installs `cursor-agent` in the vault when missing
(`curl https://cursor.com/install -fsS | bash`) and runs `cursor-agent login`
with `AGENT_CLI_CREDENTIAL_STORE=file` and `NO_OPEN_BROWSER=1`. Tokens land in
`/home/<user>/.config/cursor/auth.json` (fallback `/home/<user>/.cursor/auth.json`)
as `{ accessToken, refreshToken?, email?, userId? }`. Headless alternative:
paste a `WorkosCursorSessionToken` cookie (`CURSOR_SESSION_TOKEN`).

Host `asx cursor` does **not** use that vault CLI. Stock `cursor-agent` rejects a
custom base-url; the frontend is **Cursor Agent Local** (`agent-local`). If the
host binary is missing, launch runs
`https://cursor.com/internal-local-install?{darwin|linux|win32}=true&channel=prod`
(Vercel bootstrap; the script body pins `VERSION` +
`downloads.cursor.com/lab/{version}/…/agent-cli-local-package.tar.gz`). After
install, `agent-local update` uses `getCliDownloadUrl` (`agent-cli-local-prod`),
not the bootstrap URL. See `docs/CURSOR_DEVIN_FRONTEND_DESIGN.md` §1.2.

`asx list cursor -u` reads plan spend from:

```text
GET https://cursor.com/api/usage-summary
```

with a synthesized `WorkosCursorSessionToken=<uid>%3A%3A<jwt>` cookie
(total / auto / api percentages + on-demand $).

The gateway can also serve Cursor subscriptions to other harnesses through the
**experimental** Connect-RPC backend (`src/proxy/adapters/cursor.ts`):
HTTP/2 bidi `POST https://agentn.global.api5.cursor.sh/agent.v1.AgentService/Run`
(framed-protobuf + Jyh-cipher checksum; `fetch` cannot speak this wire, so the
adapter uses `executeRequest`). One stateless request per turn with the full
transcript inline. Field numbers live in `cursor-proto.ts` and break if Cursor
changes the schema.

## Gateway + Harness Launch

`asx start` brings up the Docker vault container, which hosts the ASX gateway
(`src/gateway/server.ts`) on 127.0.0.1:8080. The gateway serves the dashboard,
per-account quota (`/api/usage`), request stats (`/api/stats*`), dashboard
settings (`/api/settings`, the editable subset of `gateway.json`), virtual models
(`/v1/models`), Devin Connect-RPC (`POST /exa.*`), and proxied inference.
The vault image is `node:24-bookworm-slim` + a Vite/Rolldown bundle
(`dist/asx-gateway.mjs`); OAuth CLIs are installed lazily on `asx login` into
`/opt/asx-harnesses`. Host `dist/` is bind-mounted so JS edits restart the
gateway instead of rebuilding the image. `asx start` also restarts the
container when `asx-gateway.mjs` is newer than the running process. Image
rebuilds only when the Dockerfile changes. The menubar and `/dashboard` UI is
a React + Tailwind + shadcn SPA built to `dist/dashboard`. Model cards older
than six months default off (`src/gateway/model-catalog.ts`).

`asx [harness]` (claude, codex, agy, grok, pi, cursor, devin) ensures the gateway is running,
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

### Remote gateway and account registration

The gateway can serve other machines (`gateway.json` `server.publishHost`, key
roles `admin` / `manager`, fail-closed without keys, no CORS `*` when
exposed). The client resolves one target in `src/client/target.ts`: the local
vault by default, or the URL from `asx remote set` / `ASX_GATEWAY_URL`. In
remote mode it never starts Docker; launches read `GET /api/launch-plan`
(`src/gateway/launch-plan.ts`), and `list` / `usage` read `/api/accounts` and
`/api/usage`. The menubar app exposes the same target to its web
view as `window.webkit.messageHandlers.asxClient` (`ClientBridge` in
`desktop/main.swift`): the dashboard's Settings → Gateway section and the
offline page read it, test a URL + key (`/healthz`, `/api/accounts`) and write
`client.json`, then the app reloads onto the new gateway. Only the current
gateway's origin or the local offline page may call it.

The gateway is the only writer of `accounts.json` and vault credentials, in
both modes (`src/gateway/account-admin.ts`). `asx login` opens
`WS /api/login` (`src/gateway/login-socket.ts`): the gateway creates the vault
user, installs the harness, and runs its login CLI as that user in a PTY
(util-linux `script` under `runuser`, in its own process group so a disconnect
kills the chain). Binary frames carry terminal bytes both ways, text frames
carry `status` / `exit` events, and on exit 0 the gateway checks the credential
and registers the account. API keys and Claude long-lived tokens use
`PUT /api/accounts/<name>/credential`; rename and delete use the account API.
Inside the container `execInVault` runs commands directly (`runuser`) instead
of `docker exec`. Token refresh runs only in the gateway: the CLI's pre-usage
check calls `POST /api/refresh/<name>?ifExpired=1`. The PTY is sized once from
the client's window; `script` offers no resize after start.

### Session tokens

Harnesses never see an API key (except against a gateway that predates
session tokens, which answers 404: then the CLI key is injected as before; any
other issuance failure stops the launch). `setupAgentProxyEnv` asks the gateway for a
per-launch token (`POST /api/sessions` with the CLI's admin/manager key;
`src/gateway/session-tokens.ts`) and injects it as the harness's key
(`ASX_SESSION_TOKEN`, `ASX_SESSION_ID`); `asx` ends it on exit and SIGINT/SIGTERM
(`DELETE /api/sessions/:id`). Tokens are `asxs_` + 32 random bytes; the
`sessions` table in stats.sqlite keeps only their sha256 with the launch's
harness, profile, host, cwd and issuing key, and a token unused for 7 days is
ended as `idle`. `requiredScope` maps paths to the least scope (`session` for
the model APIs, `manager` for `/api/*`, `admin` for key writes); a session token
is `session`, so it cannot reach `/api`. Requests carry the session id in the
request context (`requests.session_id`; loopback replays forward
`x-asx-session-id`), so usage can be analysed per launch. In keyless mode every
caller is trusted, but a live token still names its session. A token is valid
only while its issuing key is still in `apiKeys`, and an open Responses
websocket re-checks its session on every turn, so revoking takes effect there
too.

### Admin page

`/dashboard/admin` is the same SPA bundle routed by path (`dashboard/src/admin`),
backed by `/api/admin/*` (`src/gateway/admin-api.ts`; manager role, API key
writes admin). Each request
runs in an `AsyncLocalStorage` context (`src/gateway/request-context.ts`) holding
the inbound key id (`id` in gateway.json, else `k_` + a hash prefix of the key)
and the normalized endpoint; `recordRequest` stores both (`key_id`, `endpoint`
columns, added by an in-place migration). Loopback replays (compaction,
websocket turns) carry them in `x-asx-key-id` / `x-asx-endpoint`, trusted only
with the internal token. Key management rewrites `apiKeys` in gateway.json
(tmp + rename, other keys untouched) and refuses a set with no admin key, or no
key on an exposed gateway.

Provider home env vars (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`,
`XDG_DATA_HOME`, ...) select where a native CLI reads its config. ASX points the
vault login shell and local credential readers at the right homes.

### Dashboard Quota

`/api/usage` returns one row per account with one view per quota window
(label, used percent, elapsed percent, reset label, pace note). Adapters
that implement `getQuotas()` supply labeled windows with real window starts;
others fall back to parsing `getUsage()` text. Rows render one bar per window
with the same encoding as the CLI: used fill in level colors, elapsed-window
shading, and a dimmed over-pace segment.

Leftover `share` / non-vault `profileType` fields on old records are ignored at launch.

## ASX Proxy

ASX Proxy is the wire-conversion layer hosted by the gateway. Launched harnesses send provider-native requests to it; it converts them to COMMON requests, calls the backend upstream, and streams COMMON events back framed for the agent. Stored backend credentials never leave the gateway.

Two paths per request, decided by wire family (`src/proxy/wire-family.ts` — the request *path* determines the schema the agent actually sent):

- **Same schema → passthrough** (`src/proxy/passthrough.ts`): auth headers, upstream URL, and model id are rewritten; the request body and response stream are preserved verbatim (thinking blocks + signatures, images, native tools, provider-specific fields). Claude `count_tokens` is forwarded upstream when the backend is Claude-family.
- **Different schema → COMMON transcode**: `agent.parseRequest` → `CommonRequest` (with `parts` for images/thinking, `tools[].native` for builtins, `thinking`/`sourceFamily` hints) → `backend.buildRequest`. Cross-wire conversion is intentionally lossy: unsigned/foreign thinking blocks are dropped (replayed signatures hard-400 upstream), unknown builtins are dropped rather than faked as function schemas, and thinking events are discarded for agents whose wire cannot carry them.

Full spec: [Proxy Protocol](./docs/PROXY_PROTOCOL.md).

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
  `_MODEL` carries a slot marker (`asx-slot:haiku:<launch pick>`) while `_NAME`
  stays the plain id: main-session calls use the launch pick, and a subagent's
  `model: haiku` moves to the same slot on the account the session is on.
- **Grok**: a scratch `GROK_HOME/config.toml` with one `[model."<id>"]` entry per backend
  model (grok appends `/chat/completions` to `base_url`), a dummy `api_key` so headless
  `grok -p` skips login, and `permission_mode = "always-approve"`.
- **Cursor (host)**: `agent-local --authless` with `CURSOR_LOCAL_AGENT_BASE_URL=<gw>/v1`.
  Speaks existing `/v1/chat/completions` or `/v1/messages` — no Cursor RPC on the
  frontend.
- **Devin (host)**: isolated `XDG_DATA_HOME` + dummy `credentials.toml`
  (`api_server_url=<gw>`). CLI hits `POST /exa.*`; only `GetChatMessage` is real
  inference. Frontend RPC bodies may be Connect-JSON; the **upstream** Devin
  backend is binary `application/connect+proto` (JSON gets HTTP 415).
- **Pi**: `PI_CODING_AGENT_DIR` with a Chat Completions custom provider (reuses
  the grok agent adapter).
- **agy**: isolated `HOME` + `GOOGLE_GEMINI_BASE_URL` + Gemini `generateContent`.

**Subagents follow the session's account** (`src/gateway/session-account.ts`).
Claude Code and Codex subagents send the parent's session key
(`x-claude-code-session-id` / `session-id`) plus `x-claude-code-agent-id` /
`x-openai-subagent`. A main-session request that names its account binds
session → account (12h, in memory). A subagent's bare model id prefers the
bound account over `X-ASX-Profile` (the launch-time default); if the account
does not serve it, normal routing keeps the requested model. A subagent slot
alias takes the same slot on the bound account; slot decorations such as `[1m]`
are dropped there. Main-session slot picks from `/model` do not rebind (they
look like Claude Code's background haiku calls), so after such a switch
subagents still follow the last named account. Codex rejects model ids outside
its injected catalog itself, so bare ids only reach the gateway from Claude
Code and Chat Completions harnesses.

### Proxy Adapter Composition

```mermaid
flowchart LR
  subgraph Agents["Agent adapters"]
    CodexAgent["codex<br/>Responses"]
    ClaudeAgent["claude<br/>Messages"]
    GrokAgent["grok / pi / cursor-openai<br/>Chat Completions"]
    AgyAgent["agy<br/>generateContent"]
    DevinAgent["devin<br/>Connect-RPC /exa.*"]
  end

  Common["COMMON request/events"]

  subgraph Backends["Backend adapters"]
    CodexBackend["codex"]
    ClaudeBackend["claude"]
    GrokBackend["grok"]
    ZaiBackend["zai"]
    AgyBackend["agy"]
    CursorBackend["cursor HTTP/2"]
    DevinBackend["devin connect+proto"]
  end

  CodexAgent --> Common
  ClaudeAgent --> Common
  GrokAgent --> Common
  AgyAgent --> Common
  DevinAgent --> Common
  Common --> CodexBackend
  Common --> ClaudeBackend
  Common --> GrokBackend
  Common --> ZaiBackend
  Common --> AgyBackend
  Common --> CursorBackend
  Common --> DevinBackend
```

`zai` is backend-only (no native ZAI harness). `pi` is frontend-only (no Pi
upstream). Cursor frontend reuses grok/claude wires; Cursor and Devin
backends are `binary` family and never passthrough.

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
  Auth is the OAuth Bearer token with `claude-code` beta headers. Passthrough and COMMON
  both inject the Claude Code identity system block (`CLAUDE_CODE_ID`) and default
  `User-Agent: claude-code/2.1.69` — omitting the identity caused `/v1/messages` 429
  while COMMON (which always sent it) succeeded.
- `codex`: speaks the ChatGPT `backend-api/codex/responses` contract (stream-only;
  `store:false`). A non-stream agent request drops passthrough and COMMON accumulates.
- `zai`: thinking defaults **off** (`thinking: {type:'disabled'}`) on both passthrough
  and COMMON unless the agent set `thinking.enabled` or a non-off `reasoningEffort`.
  GLM-5.x otherwise streams `reasoning_content` first and same-family grok/cursor can
  look empty. A 200 body with overload codes `1301/1302/1304/1305` is retryable.
- `grok`: `error` COMMON events are framed as `delta.content` then stop — never a silent
  empty 200. Non-stream COMMON also folds error text into the response body.
- `devin`: upstream `GetChatMessage` is `application/connect+proto` (captured from
  `devin` CLI 3000.10.21). Unframed JSON is HTTP 415; `application/connect+json` returns
  200 with a fake `resource_exhausted` on every model. Response `f9` is thinking, `f3`
  is answer text. Tool-call response frames are not decoded yet.
- `cursor`: HTTP/2 `AgentService/Run` via `executeRequest`. Family `binary`.

### Proxy Robustness

- COMMON retains native terminal reasons. Agent adapters translate token/context
  limits and filtering into their own wire's terminal fields, including Responses
  `response.incomplete`; Claude server-tool pauses retain `pause_turn`. Gemini
  prompt blocks and malformed function-call finishes surface as errors. Both the
  gateway and standalone non-stream proxy return wire errors before headers are
  committed when no tool call survives an upstream error (the gateway also
  retains responses carrying server-side search results).
- Upstream calls retry transient failures (network errors, 408/429/5xx, provider
  `isRetryable` body signals) with exponential backoff + jitter. `Retry-After` is
  honored (capped at 30s). Auth/bad-request class statuses including **415**
  (400/401/403/404/405/410/415/422) are fatal and never retry.
- Same-schema passthrough that gets 429/5xx cancels the consumed error body and
  falls back to COMMON instead of piping an empty 200. Non-transient passthrough
  failures return the original status (not a wrapped success).
- Fetch abort is TTFB-only (`ASX_PROXY_TTFB_TIMEOUT_MS`, default 120s). The timer
  is cleared when headers arrive so long SSE bodies are not killed mid-stream.
- Streaming tool-call fragments (`tool_call_delta`) are accumulated per index and
  emitted as complete `tool_call` events at stream end.
- Mid-stream upstream failures never surface as a 500: the proxy flushes
  accumulated tool calls, appends the error as SSE text, and closes with `done`.
  Client disconnects cancel the upstream read.

## Adding a Provider

Step-by-step checklist (COMMON, native tools, vault installer): [`docs/ADDING_AGENT_OR_PROVIDER.md`](docs/ADDING_AGENT_OR_PROVIDER.md). Per-provider API notes: [`docs/providers/`](docs/providers/README.md).

For credential management:

1. Add a `ProviderAdapter` implementation in `src/providers`.
2. Register it in `src/providers/index.ts`.
3. Add focused tests for login, usage, quotas, or refresh behavior.

For vault login support (default `asx login` path):

1. Map the container login plan in `resolveVaultLoginPlan()` (`src/docker/vault-login.ts`).
2. Map the container credential path in `getProviderCredPath()` (`src/docker/credentials.ts`).
3. Add an install recipe in `src/engine/harness-install.ts` (npm package, curl installer, or install script) so the auth CLI exists in the vault image.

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
