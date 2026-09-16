# Competitor Analysis — AI Subscription → API Backend

2026-09-16. Survey of projects that turn AI coding-tool subscriptions into
API/backend services, and the resulting gap list for asx.

## Landscape

| Project | Approach | Notes |
|---|---|---|
| `router-for-me/CLIProxyAPI` (Go) | Wire-level reverse engineering + bundled executors | Most mature. Claude/Codex/Gemini/Grok/Qwen/iFlow/Antigravity/Kiro/**Devin**. Local clone: `~/personal/CLIProxyAPI` |
| `router-for-me/CLIProxyAPIPlus` | Private fork adding third-party providers | Repo not public |
| `nguyenphutrong/quotio` | macOS menubar managing CLIProxyAPI | OAuth flows + quota scrapers are the substance. Local clone: `~/personal/quotio` |
| `starhunt/star-cliproxy` (Node) | Runs real CLI binaries as subprocesses | No wire spoofing needed. `~/personal/star-cliproxy` |
| `dwgx/WindsurfAPI` | codeium-backend-only proxy | Best-in-class upstream prompt-screen countermeasures |
| `can1357/oh-my-pi` | Devin provider via mitmproxy captures | `devin-cli` "chisel" wire format confirmed |
| code-proxy, aminmarashi/codex-proxy, claude-max-api-proxy | Single/few providers | Small |

asx's unique surface vs all of these: **Cursor inference backend** (HTTP/2
`agent.v1.AgentService/Run` bidi) and **inbound Devin gateway** (the real `devin`
CLI can front asx via `/exa.*` impersonation). Nobody else ships either.

## Devin

Reference impl: `CLIProxyAPI/internal/runtime/executor/devin_executor.go` +
`helps/devin_wire.go`, `internal/auth/devin/`, `internal/registry/devin_models*`.

### Improvements (implemented)

- [x] **D1. Wire fingerprint headers.** Send `Authorization: Basic <token>-<token>`,
  suppress `User-Agent` (was `asx-devin/0.3.0`), add `Sentry-Trace` on the chat
  stream call only. Reference: `devin_executor.go:95-130`.
- [x] **D2. f31 device fingerprint.** 732-hex fingerprint in client metadata
  (`GenerateDevinDeviceFingerprint`, seeded → deterministic via sha256 chain).
  Reference: `devin_wire.go:124-144, 247-281` (f12+f28 `chisel`, version `3000.10.21`).
- [x] **D3. f15.2 per-session turn ordinal.** Bounded per-session counter;
  first request 0 (omitted), then 1,2,3…; f15.4=14 on user-turn boundary.
  Reference: `devin_wire.go:160-178`.
- [x] **D4. Screening hardening.** Codex `apply_patch` tool-doc rewrites
  (FREEFORM→free-form, "do not wrap the patch in JSON" paraphrase);
  `x-anthropic-billing-header:` line drop; retry-with-sanitized-tools fallback:
  on a `permission_denied`/`MCP configuration issue` trailer or embedded text,
  retry once with tool descriptions stripped to names + descriptions relocated
  to the system preamble (WindsurfAPI playbook).
- [x] **D5. `permission_denied` is not auth death.** Content-screen rejections
  must never mark the credential expired (asx already only treats 401/403 as
  expired — kept).
- [x] **D6. `api_server_url` allowlist.** `devinServerUrlFromCred` accepts only
  `https://server.codeium.com`; anything else falls back to the default
  (quotio fail-closed model — credential exfil guard).
- [x] **D7. Response usage/dimension parsing.** f7 usage
  (prompt/completion/cached/status/request-id) + f28 dimension groups surfaced
  into COMMON usage events.
- [x] **D8. Thinking signature replay.** Capture response f10 signature +
  f21 signature type; replay on prompts via f11 thinking / f12 signature /
  f18 signature_type for multi-turn continuity.
- [x] **D9. Private model enum aliases.** `claude-sonnet-4-5`→`MODEL_PRIVATE_2/3`,
  `claude-haiku-4-5`→`MODEL_PRIVATE_11`, `gpt-4-1`→`MODEL_CHAT_GPT_4_1_2025_04_14`.
- [x] **D10. Prompt images.** f10 image blocks `{1 base64, 2 mime}` on prompts.

Deferred (documented, not implemented):
- PKCE OAuth login flow (`app.devin.ai/auth/cli/continue`) — asx delegates to
  the real `devin auth login` inside the vault, which is strictly more faithful.
- Remote model-catalog updater (3h refresh from models.router-for.me) — asx's
  live `GetCliModelConfigs` fetch already covers this.
- `devin.sensitive-words` user config + zero-width obfuscation.

## Cursor

No competitor ships a Cursor inference backend — nothing to port. asx's
implementation is sui generis.

### Improvements (implemented)

- [x] **C1. Bounded KV blob store.** Per-conversation blob map gets a size cap
  + LRU eviction (was unbounded `Map` — long conversations leak memory).
- [x] **C2. Multi-endpoint quota fetch.** Cursor quota reads both
  `api2.cursor.sh/auth/usage-summary` and
  `aiserver.v1.DashboardService/GetCurrentPeriodUsage` (Connect-JSON) and merges
  partial results (quotio `oauth_editors.rs` pattern).

Deferred:
- Mid-run h2 stream resume — a dead stream already falls back to a fresh run
  with the latest checkpoint state (executeRequest fallback); true reattach of
  an in-flight run is a larger effort.
- `state.vscdb` IDE-token harvesting (quotio hardened SQLite snapshot pattern)
  — current cursor-agent credential path works.
- AgentService-as-server for stock cursor-agent frontend
  (`CURSOR_DEVIN_FRONTEND_DESIGN.md` §1.5).

## Codex

Reference impl: `CLIProxyAPI/internal/runtime/executor/codex_*`,
`internal/translator/codex/`, `internal/auth/codex/`, `internal/client/codex/`.

### Improvements (implemented)

- [x] **X1. `/responses/compact` passthrough.** Codex CLI remote compaction
  posts `<base>/responses/compact`; it was falling into the `ok:true`
  non-inference stub (gateway: 404). Now routed upstream to
  `…/backend-api/codex/responses/compact` with codex auth + session headers.
- [x] **X2. Passthrough header forwarding.** `rewriteCodex` forwards
  `chatgpt-account-id`, `conversation_id`, `x-codex-turn-state`,
  `x-codex-turn-metadata`, `x-codex-beta-features`, `version`,
  `x-client-request-id`, `x-responsesapi-include-timing-metrics`,
  `session_id` from the agent's headers instead of a fixed set;
  `chatgpt-account-id` omitted when empty (was sent as `''`).
- [x] **X3. Reasoning continuity.** `include: ["reasoning.encrypted_content"]`
  on upstream requests; reasoning items (with `encrypted_content`) replayed in
  `input` on subsequent turns instead of dropped.
- [x] **X4. `chatgpt_account_id` JWT fallback.** When the stored credential has
  no `account_id`, decode `id_token` claim
  `https://api.openai.com/auth.chatgpt_account_id`.
- [x] **X5. Stream event coverage.** `parseStreamChunk` handles
  `response.incomplete`, non-function `output_item` done events.
- [x] **X6. Input item id hygiene.** 64-char cap with type prefixes
  (`msg`/`rs`/`fc`/`ctc`/`ctco`), hash-shorten overlong ids.
- [x] **X7. Quota breadth.** `additional_rate_limits` + `credits.balance`
  parsed into codex quota rows.
- [x] **X8. Per-model context windows** in `codexModelInfo` (was hardcoded 200k).

Deferred:
- WebSocket upstream transport (`wss://…/responses`, `response.create`,
  `responses_websockets=2026-02-06`) — large effort; codex CLI works over SSE.
- `spawn_agent` tool-description rewriting with the live model list
  (CPA `optimize-multi-agent-v2`) — hidden catalog aliases cover validation.
- Direct `oauth/token` refresh fallback when the in-vault `codex` binary is
  unavailable — vault refresh path works today.

## Claude

Reference impl: `CLIProxyAPI/internal/runtime/executor/claude_*` +
`helps/claude_ratelimit.go` + `helps/claude_credential_identity.go`;
`~/personal/openclaude` (faithful client source) for the true fingerprint.

### Improvements (implemented)

- [x] **L1. 401 → force refresh → retry once** on the inference path (was
  FATAL). Applies to claude-family upstreams via token-manager force-refresh.
- [x] **L2. Unified rate-limit handling.** Parse
  `anthropic-ratelimit-unified-{5h,7d,7d_oi}-{status,reset}` + `Retry-After`;
  credential-scoped cooldown → the next enabled claude account gets the retry
  (failover) instead of retrying the cooled account.
- [x] **L3. `metadata.user_id` synthesis.** JSON
  `{device_id: <64-hex per account>, account_uuid, session_id}` — preserved when
  the caller already sent one; device id persisted per account.
- [x] **L4. Request fingerprint.** Passthrough forwards `x-app`,
  `X-Claude-Code-Session-Id`, `x-stainless-*`, `x-client-request-id`; COMMON
  path sends `User-Agent: claude-cli/<ver> (external, cli)` +
  `x-app: cli` + session id; system head gets
  `x-anthropic-billing-header: cc_version=<ver>; cc_entrypoint=cli;` block and
  the identity block carries `cache_control: {type:'ephemeral'}`.
- [x] **L5. `thinking`/`output_config.effort` stripped when `tool_choice` is
  `any`/`tool`** (Anthropic 400s otherwise).
- [x] **L6. Refresh endpoint** `console.anthropic.com` → `platform.claude.com`;
  `account_uuid` retained from token response for `metadata.user_id`.

Deferred:
- `cch` client-attestation hash — Bun-native signed field; faking it is worse
  than omitting (CLIProxyAPI computes it from real client behavior).
- System-prompt relocation (mid-conversation system messages) — top-level
  stacking is valid and works.
- `/api/oauth/profile` + `claude_cli/roles` fetch for subscription tier.

## Cross-cutting

- **Multi-account failover**: L2 implements per-account cooldown for claude;
  the same registry pattern applies to codex/devin cooldowns later.
- **Quota from inference headers** (`x-codex-*`, `anthropic-ratelimit-*`) as a
  free second quota source — partially via X7/L2 parsing.
