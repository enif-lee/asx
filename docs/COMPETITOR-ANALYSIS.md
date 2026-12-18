# Competitor Analysis — AI Subscription → API Backend

> 비교 시점의 조사 기록이다. 현재 ASX 기능과 라우팅은 [아키텍처](../ARCHITECTURE.md), [기능 매트릭스](./PROVIDER_MATRIX.md)를 기준으로 한다.

2026-09-16. Survey of projects that turn AI coding-tool subscriptions into
API/backend services, and the resulting gap list for asx.

## 2026-11-12 재검토

2026-10-25 재검토 이후 각 비교 대상의 기본 브랜치 변경을 대조하고 `asx`에 반영했다.

| 대상 | 확인한 기본 브랜치 HEAD | 이번 판단 |
|---|---|---|
| [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI/commit/8bba7a77c6bcbfd993516d26606bfecaa4ff49d0) | `8bba7a77c6` (2026-11-11) | Devin wire/schema/usage 수정, Claude 7d_oi rate-limit 예외·도구 속성 키 정규화, Codex item id 문자 정규화, Gemini 도구 오류/이미지 변환, 11월 모델 카탈로그 반영 |
| [oh-my-pi](https://github.com/can1357/oh-my-pi/commit/4ad629ea51d96c18bbdfcc2252fd13b301f57f9f) | `4ad629ea51` (2026-11-12) | Antigravity `retrieveUserQuotaSummary` Hub UA 및 `gemini-argon-*` 별도 쿼터 풀 분리 반영 |
| [WindsurfAPI](https://github.com/dwgx/WindsurfAPI/commit/2511892ce7a54bad3e456758f4f77a17617e18a9) | `2511892ce7` (2026-11-12) | Devin/Windsurf 도구 JSON Schema `type` 배열(`["number", "null"]`)의 `anyOf` 변환 반영 |
| [Quotio](https://github.com/nguyenphutrong/quotio/commit/3ea984cf68a875299758afd56fa48ef850c649b1) | `3ea984cf68` (2026-11-11) | 최근 커밋은 SwiftUI/Sparkle/중국어 로컬라이제이션 위주. gateway/proxy 적용 대상 없음 |
| [star-cliproxy](https://github.com/starhunt/star-cliproxy/commit/796b648e2bd13fcd477eafc624b2e0cbb5bbea2b) | `796b648e2b` (2026-08-12) | 변경 없음 |

### 적용 (2026-11-12)

1. **Devin protobuf wire 안정성 (`src/proxy/adapters/devin.ts`).**
   - `temperature <= 0`일 때 proto3 기본값(`0.0`) 생략으로 upstream이 `1.0`으로 해석하는 문제를 막기 위해 `DEVIN_TEMPERATURE_FLOOR = 0.0001` 하한 적용 (`CLIProxyAPI` `eb6e25abe6`).
   - Responses API가 sealed reasoning 항목과 `function_call`을 별도 assistant 메시지로 분리할 때 `devinMessagesFromCommon`에서 뒤따르는 assistant 턴으로 병합하고, `f12`(`signature`)가 있을 때 `f11`(`thinking`)이 비어 있으면 `' '`을 채워 proto3 생략으로 인한 upstream 거부를 방지 (`CLIProxyAPI` `eb6e25abe6`).
   - 도구 JSON Schema의 schema 위치 `type` 배열(`["number", "null"]`)을 `anyOf`로 낮춰 Windsurf/Devin upstream의 배열 `type` 거부를 방지 (`CLIProxyAPI` `14e84c5997`, `WindsurfAPI` `07e8bb75ab`).
   - `parseDevinUsageField`에서 `CommonUsage.input`이 `field 2 + field 4 + field 5`(캐시 포함 총 입력 토큰)를 반환하도록 수정해 agent의 `input - cached` 계산 시 캐시 토큰이 이중 차감되지 않도록 수정 (`CLIProxyAPI` `feaa2e50bc`).
2. **Antigravity 쿼터 요약 UA 및 `argon` 풀 분리 (`src/proxy/agy-codeassist.ts`, `src/providers/agy.ts`).**
   - `retrieveAgyUserQuotaSummary` 호출 시 `antigravity/hub/2.23.0 darwin/arm64` UA를 전송하고, `gemini-argon-*` / `gemini-4-argon*` 버킷을 `gemini` 풀에서 분리해 별도 `argon` 풀로 집계 (`oh-my-pi` `c92d8f0140`).
3. **Claude `7d_oi` / `overage` 단독 rate-limit 판정 보강 (`src/gateway/claude-ratelimit.ts`).**
   - Anthropic이 `7d_oi` 거절 응답에서 `5h-status` 헤더를 생략하고 `7d-status: allowed`만 내려줄 때도 `5h-utilization < 1`이거나 생략된 경우 모델 한정(Fable-only) 거절로 판정해 계정 전체가 다일간 쿨다운되지 않도록 수정 (`CLIProxyAPI` `b4fa0e65cb`).
4. **Codex 입력 아이템 ID 비허용 문자 정규화 (`src/proxy/adapters/codex.ts`).**
   - `shortenCodexItemId`에서 `[a-zA-Z0-9_-]` 외 문자를 `_`로 치환하고 치환 발생 시 원본 문자열의 SHA-256 접미사를 부여해 충돌을 방지 (`CLIProxyAPI` `eb10d20dc1`).
5. **Gemini/Antigravity 도구 결과 오류 키 및 중첩 이미지 보존 (`src/proxy/adapters/agy.ts`).**
   - `isError` 도구 결과를 `{ error: ... }`로 직렬화하고 도구 결과의 이미지 파트를 `functionResponse.parts`의 `inlineData`로 양방향 보존 (`CLIProxyAPI` `894bb2444a`).
6. **Claude 비표준 도구 속성 키 정규화 (`src/proxy/adapters/claude.ts`, `src/proxy/passthrough.ts`).**
   - `input_schema` 내 속성 키가 `^[a-zA-Z0-9_.-]{1,64}$`를 벗어날 때(예: `filter[status]`) `input_schema`를 `{ type: 'object', properties: {} }`로 대체하고 원본 스키마 JSON을 `description`에 주입 (`CLIProxyAPI` `4f570be6ac`).
7. **클라이언트 버전 및 2026년 11월 모델 카탈로그 갱신 (`src/proxy/adapters/devin.ts`, `src/proxy/adapters/claude.ts`, `src/proxy/model-id.ts`, `src/gateway/model-catalog.ts`).**
   - `DEVIN_CLI_VERSION = '3000.12.43'`, `CLAUDE_CLI_VERSION = '2.1.321'` 갱신.
   - `claude-mythos-5.2`, `claude-fable-5.2`, `gpt-6.1` / `gpt-6.1-terra`, `gemini-4-carbon`, `gemini-omni-1.2-flash`, `swe-2-flash`, `nemotron-3.5-super`, `muse-ember-1.0` 반영.

## 2026-10-25 재검토

asx 기준은 `main`의 `66075c5`이다. 기존 비교 대상의 현재 기본 브랜치와
2026-09-16 이후 변경을 조회하고, CLIProxyAPI는 마지막 비교 기준 `2430354` 이후의
추론 변환·executor 변경을 대조했다. 아래 SHA는 이번 조회의 고정점이며 자동 추적은 아니다.

| 대상 | 확인한 기본 브랜치 HEAD | 이번 판단 |
|---|---|---|
| [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI/commit/bc0643405a1d0adf77dd0f109972ac3313d66397) | `bc0643405a` (2026-10-24) | 종료 사유와 Gemini 프롬프트 차단 처리 적용 |
| [Quotio](https://github.com/nguyenphutrong/quotio/commit/210cdb00ad21dc8ceca551dc427a7fb5d1a6a664) | `210cdb00ad` (2026-10-23) | 최근 변경의 중심은 quota/UI/vault. proxy 통합 대상 아님 |
| [star-cliproxy](https://github.com/starhunt/star-cliproxy/commit/796b648e2bd13fcd477eafc624b2e0cbb5bbea2b) | `796b648e2b` (2026-08-12) | 이전 조사 이후 기본 브랜치 변경 없음 |
| [WindsurfAPI](https://github.com/dwgx/WindsurfAPI/commit/70f45c8f74387d74e924e37d449acefdf65cd971) | `70f45c8f74` (2026-10-25) | 이미지 전달·Claude의 context editing/deferred tools 변경 검토. 현재 범위에서는 보류 |
| [oh-my-pi](https://github.com/can1357/oh-my-pi/commit/0b5c27ab24719c86a5986b95ee55f4e75bc1aaa0) | `0b5c27ab24` (2026-10-22) | Claude root union 도구 스키마의 속성 손실 수정 적용 |

### 적용

- **종료 의미 보존.** CLIProxyAPI의 [Gemini 종료 사유 수정](https://github.com/router-for-me/CLIProxyAPI/commit/3f5d3a161b0861f18c6fa1d101e9a0446448ad33),
  [Claude 종료 사유 매핑](https://github.com/router-for-me/CLIProxyAPI/commit/aadb34f9161a7d4f1b5a3e30cd286452206d5188)을 대조했다.
  asx는 Claude `message_delta.delta.stop_reason`을 무시하고, Codex의
  `response.incomplete`도 `stop`으로 바꿨다. 이제 native 이유를 COMMON에 보존하고
  각 agent가 `max_tokens` / `length` / `MAX_TOKENS` /
  `response.incomplete`와 `incomplete_details`로 변환한다. 거부·콘텐츠 필터와
  Claude `pause_turn`도 보존한다. 스트림과 비스트림 모두 적용하며, 제한 종료를
  도구 호출 여부로 정상 종료로 덮어쓰지 않는다. 같은 wire의 passthrough는 그대로다.
- **빈 성공 대신 명시적 오류.** 같은 Gemini upstream 수정에 맞춰
  `promptFeedback.blockReason`(candidate가 없고 unspecified가 아닌 경우), SSE의
  `error`, `MALFORMED_FUNCTION_CALL`을 COMMON 오류로 내보낸다. gateway뿐 아니라
  standalone proxy의 비스트림 응답도 오류를 빈 HTTP 200으로 숨기지 않는다.
  두 HTTP 경로는 기존 gateway 오류 포맷 함수를 공유한다.
- **Claude union 스키마의 속성 보존.** oh-my-pi의 [root union 수정](https://github.com/can1357/oh-my-pi/commit/0d20eee217ab90c087baf48d9989207e7197f7fd)을 대조했다.
  asx는 이미 root combinator folding이 있었지만 같은 이름의 속성을 마지막
  분기로 덮어썼고, 첫 combinator만 제거했다. 이제 모든 root combinator를 접고,
  서로 다른 속성 선언은 중첩 `anyOf` / `allOf`로 남기며 필수 속성을 보존한다.
  이 변환은 여전히 손실 변환이며 union의 분기 간 상관관계까지 검증하지 않는다.
- **설치된 Codex CLI 검사 호환.** 로컬 `codex-cli 0.164.0`은 dummy API key로
  `login status`를 실행하면 종료 코드 0과 `API key configured`를 출력한다.
  기존 `logged in` 전용 assertion은 변경 전 코드에서도 실패했다. 실제 provider
  인증 성공으로 해석하지 않고, key 설정 여부를 검사하는 테스트가 두 문구와
  성공 종료 코드를 확인하도록 고쳤다.

### 보류·이미 충족

- CLIProxyAPI의 [명시적 parallel_tool_calls=false 보존](https://github.com/router-for-me/CLIProxyAPI/commit/99d1698f7c59bd8bd694974486e45eaca7bf1879)은
  asx의 Codex backend와 Claude `disable_parallel_tool_use` 변환에 이미 반영되어 있다.
- CLIProxyAPI의 [Gemini $ref sibling 수정](https://github.com/router-for-me/CLIProxyAPI/commit/29150a2262b4e9d102986c7775d794c7122670a7)은
  참조 해소·순환·팽창 예산을 포함하는 별도 작업이다. 현재 proto Schema sanitizer에
  일부만 이식하면 제약을 잘못 합칠 수 있어 이번 변경에서는 다루지 않는다.
- Quotio의 [stale quota/실패 표시](https://github.com/nguyenphutrong/quotio/commit/9dfaf803da77462e94f9bb7405af50cf01be959c)는
  현재 asx의 quota cache/backoff/stale 표시에 대응한다. 호스트 credential 수집과
  Quotio 통합은 vault-only 원칙 및 기존 비범위 결정을 유지한다.
- WindsurfAPI의 [Claude context editing/deferred tools](https://github.com/dwgx/WindsurfAPI/commit/774f70fc1668cd74d3e7d1393dc427aa438afa12)는
  지원하지 않는 편집 거절·도구 지연 로딩 정책을 포함한다. asx의 같은 wire 요청은
  원문을 전달하지만 교차 wire에서 같은 의미를 지원하려면 COMMON 확장이 필요하다.
  지원을 가장하는 필드 복사나 context 삭제는 추가하지 않았다.

검증은 native SSE fixture, 임시 HTTP gateway/standalone proxy, 기존 전체 비-live
테스트와 빌드로 한다. 실제 계정·유료 provider 호출 및 실행 중 vault 재시작을 수행하는
live Docker 테스트는 별도 검증 대상이다. 종료 사유의 의미는
[Anthropic 문서](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons),
[Gemini API](https://ai.google.dev/api/generate-content),
[Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create)도 대조했다.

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
