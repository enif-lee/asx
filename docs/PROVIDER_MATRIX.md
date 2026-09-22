# Provider Capability Matrix

ASX가 지원하는 프로바이더별 기능 매트릭스. **구현 이유·역분석 API·vault 경로**는 [`docs/providers/`](./providers/README.md). 새 제공자 체크리스트는 [`ADDING_AGENT_OR_PROVIDER.md`](./ADDING_AGENT_OR_PROVIDER.md).

각 컬럼의 정의:

| 컬럼 | 의미 |
|---|---|
| **Frontend (Harness)** | `asx <harness>`로 네이티브 CLI를 게이트웨이에 연결해 실행 가능한가 + 게이트웨이가 받아들이는 agent wire 프로토콜 |
| **Backend** | 저장된 프로필 credential로 실제 upstream 추론 API를 호출할 수 있는가 (`BackendAdapter`) |
| **Models API** | 프로바이더의 모델 카탈로그를 라이브로 가져오는 upstream 엔드포인트 (`refreshBackendChoices`) |
| **Gateway API** | 게이트웨이(127.0.0.1:8080)에서 해당 프로바이더와 연결되는 로컬 엔드포인트/라우팅 |
| **Usage Tracking** | 쿼터/사용량 조회 엔드포인트와 윈도우 (`getUsage` / `getQuotas` → `asx usage`, `/api/usage`) |

## 요약 매트릭스

| Provider | ID (alias) | Frontend | Backend | Models API | Usage Tracking |
|---|---|---|---|---|---|
| Claude Code | `claude` (`claude-code`) | ✅ `asx claude` — Anthropic Messages | ✅ | ✅ `/v1/models` | ✅ 5h + 7d |
| Codex | `codex` | ✅ `asx codex` — Responses | ✅ | ✅ `/codex/models` | ✅ 5h(Plus) + 7d |
| Grok / xAI | `grok` (`xai`) | ✅ `asx grok` — Chat Completions | ✅ | ✅ `/v1/models` (OIDC·key) | ✅ 주간 풀 + 월간 allowance |
| Z.AI | `zai` (`glm`) | ❌ | ✅ | ✅ `/paas/v4/models` | ✅ 5h 토큰 쿼터 |
| Cursor | `cursor` | ⚠️ `asx cursor` — `agent-local` only | ✅ experimental | ✅ `AiService/AvailableModels` | ✅ total / auto / api |
| Pi | `pi` | ✅ `asx pi` — Chat Completions (grok wire 재사용) | ❌ | — | ❌ (레이블만) |
| Antigravity | `agy` (`gemini`) | ✅ `asx agy` — Gemini generateContent | ✅ | ✅ `fetchAvailableModels` / `/v1beta/models` | ✅ gemini (7d/5h) + claude (7d/5h) 풀 |
| Devin | `devin` | ⚠️ `asx devin` — Connect-RPC surface | ✅ | ✅ `GetCliModelConfigs` + 팀 설정 캐시 | ✅ daily + weekly + credits |

범례: ✅ 지원 · ⚠️ 부분 지원 · ❌ 미지원 · — 해당 없음

---

## 공통 Gateway API

게이트웨이는 vault 컨테이너 안에서 `127.0.0.1:8080`으로 동작하며(`src/gateway/server.ts`), 모든 프로바이더가 아래 표면을 공유한다.

| Endpoint | 설명 |
|---|---|
| `GET /healthz`, `/health` | 헬스체크 |
| `GET /dashboard`, `/` | 웹 대시보드 UI (계정별 쿼터 바, 가상 모델) |
| `GET /api/accounts` | 저장된 프로필 목록 + 토큰 보유 여부 |
| `GET /api/stats` | 계정별 all-time request 카운터 + 캐시된 쿼터 |
| `GET /api/stats/summary` | sqlite 롤업 (`?days=7&account=&provider=&model=`) |
| `GET /api/stats/requests` | 최근 inference 행 (`?limit=50&status=`) |
| `GET /api/usage` (`?refresh=1`) | 계정별 쿼터 윈도우 (label, usedPct, elapsedPct, reset, pace) |
| `POST /api/refresh/<account>` | 수동 credential 갱신 (quota cache invalidate 포함) |
| `GET /v1/models`, `/models`, `/v1beta/models` | 가상 모델 카탈로그. 응답 형식은 클라이언트에 따라 변환: `anthropic-version` 헤더 → Anthropic 형식, `v1beta` → Gemini 형식, 그 외 → OpenAI `list` 형식 (`owned_by` = account) |
| `POST /v1/responses` | Codex (Responses) agent wire |
| `POST /v1/messages` | Claude (Anthropic Messages) agent wire |
| `POST /v1/messages/count_tokens` | 토큰 추정 (`estimateAnthropicInputTokens`) |
| `POST /v1/chat/completions`, `/v1/completions` | Grok / Pi (Chat Completions) agent wire |
| `POST /v1beta/models/<m>:generateContent` · `:streamGenerateContent` | agy (Gemini) agent wire |
| `POST /exa.*` | Devin CLI Connect-RPC (`GetUserStatus`, `GetCliTeamSettings`, `GetCliModelConfigs`, `GetChatMessage`, stubs) |

라우팅 규칙:

- **소스(frontend) 감지** — `detectSourceProvider()`: `/messages`→claude, `/responses`→codex, `/generateContent`→gemini(agy), `/chat/completions`·`/completions`→grok (UA에 `codex` 포함 시 codex). 기본값 codex. `/exa.*`는 이 함수를 타지 않고 Devin Connect-RPC 핸들러로 분기.
- **백엔드 계정 선택** — `parseModelRoute()`: 가상 모델 id(`<account> <PrettyModel>`), 레거시 `<account>--<model>`, `<account>:<model>` 합성 id, 또는 `x-asx-profile` / `x-profile` 헤더. 폴백 순서: `defaultProfile` → `personal.codex` → active codex → active claude → 첫 계정.
- **Credential 해석** (`token-manager.ts`) — vault 유저 홈 파일만 읽는다 (host fallback 없음). `isExpired()` → `refresh()`를 single-flight로 수행하고 vault에서 다시 읽는다. 60초 메모리 캐시.

모델 카탈로그 해석 순서 (`src/proxy/models.ts`): env `ASX_<PROV>_MODELS` → `<config>/models.json` → 메모리 캐시 → 디스크 캐시(`model-cache.json`) → 리모트 API → 내장 기본값.

---

## 프로바이더별 상세

### Claude (`claude`, alias `claude-code`)

| 항목 | 내용 |
|---|---|
| Frontend | `asx claude`. Agent wire: Anthropic Messages (`POST /v1/messages`, `/v1/messages/count_tokens` 지원). Injection: `ANTHROPIC_BASE_URL` + 더미 `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`; 내장 4슬롯(OPUS/SONNET/HAIKU/FABLE)을 `ANTHROPIC_DEFAULT_<SLOT>_MODEL{,_NAME,_DESCRIPTION}`로 백엔드 모델에 리맵; `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`; 비-claude id는 `claude-asx-` prefix로 노출 후 요청 시 복원 |
| Backend | `POST https://api.anthropic.com/v1/messages?beta=true`. Bearer OAuth + `anthropic-beta: claude-code-20250219,oauth-2025-04-20` + `User-Agent: claude-code/2.1.69`. system 첫 블록은 Claude Code identity 강제(passthrough·COMMON 모두). identity 누락 시 `/v1/messages`가 429를 내는 경우가 있다. cross-provider 실행 시 extended thinking 비활성(fable 제외), `temperature/top_p/top_k` 미전송 |
| Models API | `GET https://api.anthropic.com/v1/models` (Bearer + oauth beta). 기본값: `claude-opus-4-8`, `claude-sonnet-4-6`, `claude-haiku-4-5-20251001` |
| Usage | `GET https://api.anthropic.com/api/oauth/usage` → `five_hour`/`seven_day` utilization + `resets_at` → `5h`/`7d` 윈도우 |
| Credential | **vault-only**: `/home/<u>/.claude/.credentials.json` (fallback `/home/<u>/.claude.json`); `claudeAiOauth{accessToken, refreshToken, expiresAt, rateLimitTier, subscriptionType}`. `--long-lived`는 `{type:'claude-code-oauth-token'}` 저장. host Keychain/파일은 읽지 않음 |
| Refresh | `POST https://console.anthropic.com/v1/oauth/token` (refresh_token grant, client_id `9d1c250a-…`). 회전된 credential은 vault에만 기록 |
| Vault login | `claude auth login` (npm `@anthropic-ai/claude-code`) |

### Codex (`codex`)

| 항목 | 내용 |
|---|---|
| Frontend | `asx codex`. Agent wire: OpenAI Responses (`POST /v1/responses`; UA가 `codex`인 `/chat/completions`도 codex로 감지). Injection: scratch `CODEX_HOME`에 `config.toml`(`model_provider="asx-proxy"`, `wire_api="responses"`, `base_url=<gw>/v1`) + `models.json` 카탈로그(전체 `ModelInfo` shape) + 더미 `auth.json` |
| Backend | `POST https://chatgpt.com/backend-api/codex/responses`. Bearer `access_token` + `chatgpt-account-id` + `OpenAI-Beta: responses=experimental` + `originator: codex_cli_rs` + `session_id`. 스트림 전용(비스트림 요청은 서버가 누적). `reasoning.effort` 지원, `store:false` |
| Models API | `GET https://chatgpt.com/backend-api/codex/models` (Bearer + `ChatGPT-Account-Id`). 기본값: `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5` |
| Usage | `GET https://chatgpt.com/backend-api/wham/usage` → `rate_limit.primary_window`/`secondary_window` (`limit_window_seconds`: 18000→5h, 604800→7d; Pro는 7d만), `plan_type`, `limit_reached` |
| User Info | plan은 `id_token`의 `https://api.openai.com/auth` claim → `chatgpt_plan_type`, `chatgpt_subscription_active_until` |
| Credential | **vault-only**: `/home/<u>/.codex/auth.json` — `{tokens:{access_token,id_token,account_id,refresh_token}}`. host `~/.codex`는 읽지 않음 |
| Refresh | 컨테이너 안에서 `codex doctor --summary` → `codex login status` (vault 유저 home의 auth.json을 in-place refresh) |
| Vault login | `codex login --device-auth` (npm `@openai/codex`) |

### Grok / xAI (`grok`, alias `xai`)

| 항목 | 내용 |
|---|---|
| Frontend | `asx grok`. Agent wire: OpenAI Chat Completions (`POST /v1/chat/completions`). Injection: scratch `GROK_HOME` — 세션/훅/스킬은 `~/.grok` 심링크, `config.toml`은 복제 후 `allowed_models`·`[model."<id>"]` 덮어씀 (1.0 퍼스트파티 카탈로그 차단). `auth.json` 미공유 |
| Backend | OIDC JWT(`ey…`) → `POST https://cli-chat-proxy.grok.com/v1/chat/completions` (grok-cli 헤더군 + `x-grok-model-override`). API key(`xai-…`) → `POST https://api.x.ai/v1/chat/completions`. `reasoning_effort` 지원. 스트림 전용 |
| Models API | OIDC → `GET https://cli-chat-proxy.grok.com/v1/models`; API key → `GET https://api.x.ai/v1/models`. 기본값: `grok-build` |
| Usage | OIDC → `GET https://cli-chat-proxy.grok.com/v1/billing` + `?format=credits` → 주간 풀(`7d`), 제품별 breakdown(`7d/<product>`), 월간 allowance(`monthly`, $), prepaid balance, on-demand. API key → `GET https://api.x.ai/v1/api-key`(메타데이터) + `/v1/models`의 rate-limit 헤더 |
| Credential | **vault-only**: `/home/<u>/.grok/credentials.json` (fallback `auth.json`) — issuer-keyed wrapper `{"<issuer>::<uuid>":{key,refresh_token,oidc_issuer,oidc_client_id,expires_at}}` 또는 API key. host `~/.grok`/env는 읽지 않음 |
| Refresh | `POST <oidc_issuer>/oauth2/token` (form-encoded refresh_token grant, grok-cli 헤더 필요 — 아니면 Cloudflare 거부). 회전된 credential은 vault에만 기록 |
| Vault login | `grok login` (`curl -fsSL https://x.ai/cli/install.sh | bash`, root 설치 후 바이너리 정규화) |

### Z.AI (`zai`, alias `glm`)

| 항목 | 내용 |
|---|---|
| Frontend | ❌ (backend-only — 네이티브 ZAI agent 없음) |
| Backend | `POST https://api.z.ai/api/coding/paas/v4/chat/completions`. Bearer API key. thinking **기본 off** (`thinking:{type:disabled}`) — GLM-5.x가 `reasoning_content`만 먼저 흘려 same-family grok/cursor가 빈 응답처럼 보이기 때문. 에이전트가 `thinking.enabled`이거나 non-off `reasoningEffort`일 때만 on. 200 바디 overload 코드(1301/1302/1304/1305)는 `isRetryable` |
| Models API | `GET https://api.z.ai/api/coding/paas/v4/models` — 로그인 시 key 검증에도 사용. 응답은 oldest-first라 flagship-first로 재정렬(`rankZaiModelId`). 기본값: `glm-5.2`, `glm-5.2[1m]`, `glm-4.5-air` |
| Usage | `GET https://api.z.ai/api/monitor/usage/quota/limit` (Authorization: key 그대로) → `TOKENS_LIMIT`의 `percentage`(remaining → 사용량으로 반전) + `nextResetTime` → `5h` 윈도우 |
| User Info | ❌ API key만 — 계정 레이블만 표시 |
| Credential | `asx login zai` 프롬프트 또는 `ASX_ZAI_API_KEY`로 수집한 API key. vault에만 저장 (host 미러 없음) |
| Vault login | `api-token` kind (바이너리 exec 없음) |

### Cursor (`cursor`)

| 항목 | 내용 |
|---|---|
| Frontend | ⚠️ `asx cursor` (alias `cursor-agent`). Stock `cursor-agent`는 커스텀 base-url을 거부하므로 **`agent-local`** 이 필요 (`ASX_CURSOR_AGENT_LOCAL` → PATH `agent-local`/`cursor-agent-local` → `~/.local/bin` → Cursor Private Inference.app; 없으면 호스트에서 `cursor.com/internal-local-install` 실행). Injection: 격리 `CURSOR_CONFIG_DIR`, `CURSOR_ENABLE_AUTHLESS=1`, `CURSOR_LOCAL_AGENT_BASE_URL=<gw>/v1`, dummy `CURSOR_LOCAL_AGENT_API_KEY`, `AGENT_LOCAL_MODELS`, `CURSOR_LOCAL_AGENT_HEADERS: X-ASX-Profile`. Wire는 기존 `/v1/chat/completions`(grok) 또는 `/v1/messages`(claude) |
| Backend | ⚠️ experimental. `POST https://agentn.global.api5.cursor.sh/agent.v1.AgentService/Run` — Connect-RPC framed-protobuf, **HTTP/2 전용**(fetch 불가 → 커스텀 `executeRequest`), Jyh-cipher checksum. stateless 실행(전체 transcript를 한 턴에 inline), tool은 MCP def/call로 변환. `base[effort=high]` variant 문법 |
| Models API | `POST https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels` (`application/proto`, Connect-JSON fallback). `supportsAgent` 모델만 picker에 노출. 기본값: `composer-2.5`, `claude-opus-4-8`, `claude-sonnet-4-6`, `gpt-5-mini` |
| Usage | `GET https://cursor.com/api/usage-summary` — synthesized `WorkosCursorSessionToken=<uid>%3A%3A<jwt>` 쿠키. → `total`/`auto`/`api` 퍼센트 + on-demand $ + `billingCycleStart/End`. 팀/엔터프라이즈는 display message 파싱 fallback |
| Credential | **vault-only**: `/home/<u>/.config/cursor/auth.json` — WorkOS JWT `{accessToken,refreshToken,email}`. host IDE/File은 읽지 않음 |
| Refresh | `POST <endpoint>/auth/exchange_user_api_key`(vault에 저장된 apiKey 보유 시). host live 세션 adopt 없음 |
| Vault login | `cursor-agent login` (`AGENT_CLI_CREDENTIAL_STORE=file`, `NO_OPEN_BROWSER=1`; 없으면 `curl https://cursor.com/install`로 per-user 설치). headless 대안: `CURSOR_SESSION_TOKEN` 쿠키 붙여넣기 |

**Frontend feasibility** (cursor-agent 번들 역분석 결과):

- stock `cursor-agent`는 `--endpoint`(`CURSOR_API_ENDPOINT`, api2.cursor.sh), `--agent-endpoint`(AgentService host, hidden), `--website-url`, `--api-key`/`--auth-token`, `-H/--header`를 지원하고 `cli-config.json`의 `network.useHttp1ForAgent`로 HTTP/1.1+SSE 다운그레이드도 가능. 다만 `--agent-endpoint`가 기대하는 `agent.v1.AgentService`는 **stateful agent orchestration bidi RPC**(inference가 아니라 세션/툴 협상 프로토콜)라 서버를 직접 구현해야 해서 shim 수준이 아님.
- `--base-url`/`--authless`/`--local-agent-api-key`/`--enable-bedrock` 플래그는 stock 바이너리에 컴파일돼 있으나 `localAgentRuntime` 주입 여부로 gate → stock에서는 `Error: --base-url can only be used with agent-cli-local`.
- 별도 배포판 **`agent-local`**(Cursor Agent Local / "Cursor Private Inference" 빌드, 동일 코드베이스 + `localAgentRuntime` 주입)는 커스텀 endpoint를 **공식 지원**:
  - base URL: `--base-url` / `CURSOR_LOCAL_AGENT_BASE_URL` / `ANTHROPIC_BASE_URL` (쉼표 구분 멀티 endpoint failover, path `/` → `/v1` 정규화)
  - API key: `--local-agent-api-key` / `CURSOR_LOCAL_AGENT_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `CURSOR_LOCAL_AGENT_API_KEY_HELPER`(외부 스크립트, TTL `CURSOR_LOCAL_AGENT_API_KEY_HELPER_TTL_MS`, 기본 20분)
  - wire: flag help 기준 "OpenAI-compatible or Anthropic Messages" — 즉 asx의 `/v1/chat/completions`(grok agent) 또는 `/v1/messages`(claude agent)로 바로 연결 가능
  - `--authless`/`CURSOR_ENABLE_AUTHLESS=1`: Cursor 로그인 불필요, telemetry/백엔드 서비스 off (MCP·로컬 plugin·generateImage는 유지). authless에서 base-url을 cursor.sh/cursor.com으로 지정하면 차단(`CURSOR_LOCAL_AGENT_ALLOW_CURSOR_HOST`로 해제)
  - `CURSOR_LOCAL_AGENT_MAX_RETRIES` (기본 10, 최대 100), `CURSOR_LOCAL_AGENT_HEADERS` (추가 헤더, `User-Agent` 거부)
  - `--enable-bedrock`/`CURSOR_ENABLE_LOCAL_BEDROCK`: AWS Bedrock provider 모드 (region/`CURSOR_BEDROCK_BASE_URL`/`CURSOR_BEDROCK_DEFAULT_MODEL`)
- `asx cursor`는 위 `agent-local` 경로로 구현됨. 호스트에 없으면 `https://cursor.com/internal-local-install?{darwin\|linux\|win32}=true&channel=prod` 를 실행한다. 이 경로는 버전 슬러그가 아니라 Vercel 부트스트랩 라우트다 — 요청마다 스크립트 본문의 `VERSION`/`URL_PREFIX`만 최신 prod 빌드로 바뀐다. 바이너리는 `downloads.cursor.com/lab/{version}/{os}/{arch}/agent-cli-local-package.tar.gz`. 설치 이후 업데이트는 `agent-local update` → `getCliDownloadUrl(agent-cli-local-prod)`. vault 이미지에는 넣지 않음 — vault login은 계속 `cursor.com/install` + `cursor-agent`. 공개 문서에는 Agent Local installer가 없고, `cursor-agent-acp`는 stock CLI ACP 래퍼라 이 경로와 무관하다.

### Pi (`pi`)

| 항목 | 내용 |
|---|---|
| Frontend | ✅ `asx pi`. Agent wire: OpenAI Chat Completions — `grokAgent` 재사용 (pi의 `api:"openai-completions"` custom provider). Injection: `PI_CODING_AGENT_DIR`에 `models.json`(asx-proxy provider + 모델 목록) + `settings.json`(`defaultProvider`/`defaultModel`, `defaultProjectTrust:"always"`) + 빈 `auth.json` |
| Backend | ❌ (harness 전용 — pi는 멀티 프로바이더 credential 컨테이너) |
| Models API | — (선택된 백엔드 프로필의 모델이 노출됨) |
| Usage | ❌ `getUsage`/`getQuotas` 미구현 — 계정 레이블만 표시 |
| User Info | 레이블은 프로바이더 키 목록(`anthropic+openai` 등) |
| Credential | **vault-only** (harness 전용 컨테이너): `PI_AUTH_JSON`으로 주입한 멀티-프로바이더 맵. host `~/.pi`는 읽지 않음 |
| Vault login | 네이티브 비대화형 로그인 없음 — `asx vault shell <user>`에서 TUI `/login` 완료 후 `asx login pi` 재실행으로 capture |

### Antigravity / Gemini (`agy`, alias `gemini`)

| 항목 | 내용 |
|---|---|
| Frontend | ✅ `asx agy`. Agent wire: Gemini `generateContent` (`POST /v1beta/models/<m>:generateContent` · `:streamGenerateContent`; `/generateContent` 경로로 감지). Injection: 격리 `HOME` + `GOOGLE_GEMINI_BASE_URL` + `~/.gemini/antigravity-cli/settings.json`의 `customModels`(`gemini-api://<host>/models/<id>`) + `agy models` 셸 래퍼 + macOS `security` stub |
| Backend | credential로 분기. OAuth → `POST https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse` + `{project,model,userAgent,requestId,request}` 봉투 + `User-Agent: antigravity/<ver>` (없으면 403). API key → `POST generativelanguage.googleapis.com/v1beta/models/<m>:streamGenerateContent` + `x-goog-api-key`. OAuth SSE는 `{"response":{…}}` 봉투 — 파이프는 `createSseUnwrapper`, 파서는 `j.response ?? j`. gemini-3+ `functionCall` 재생엔 `thoughtSignature` 필수 — `agy1.` 태그 + call_id stash + `skip_thought_signature_validator` fallback |
| Models API | OAuth: `POST /v1internal:fetchAvailableModels` (`isInternal`/`chat_*`/`tab_*` 제외, `recommended` 우선 + variant 정렬). API key: `GET generativelanguage.googleapis.com/v1beta/models`. 기본값: `gemini-2.5-pro`, `2.5-flash`, `2.0-flash`, `1.5-pro` |
| Usage | ✅ OAuth: `POST /v1internal:retrieveUserQuota` → 공유 풀 2개로 집계 — `gemini`(gemini-*) + `Claude`(비-Gemini), 풀당 최악 버킷/가장 이른 reset. API key 계정은 마스킹된 키만 표시 |
| Credential | **vault-only**: `/home/<u>/.gemini/antigravity-cli/antigravity-oauth-token` (OAuth) 또는 `/home/<u>/.gemini/oauth_creds.json` (API key). host Keychain/파일/env는 읽지 않음 |
| Refresh | `isExpired` = `token.expiry` 파싱. `refresh`: `POST oauth2.googleapis.com/token` (Antigravity 공개 client) → 회전 토큰을 `antigravity-oauth-token`에 merge 기록. `invalid_grant` → needsRelogin |
| Vault login | bare `agy` 대화형 TUI — 미인증 시 "Select login method" 표시 → Google OAuth 선택 → URL + 코드 붙여넣기 (브라우저 불필요). `agy auth login` 서브커맨드는 없음. 종료 후 `antigravity-oauth-token` capture |

### Devin (`devin`)

| 항목 | 내용 |
|---|---|
| Frontend | ⚠️ `asx devin`. Injection: 격리 `XDG_*` + dummy `credentials.toml` + `WINDSURF_API_SERVER_URL` + `DEVIN_MODEL` 핀. Gateway `POST /exa.*`: status/models/team settings는 synthetic proto (`label=1`,`model_uid=22`). `GetChatMessage`는 Connect 프레임 `f3` 텍스트. 라이브 매트릭스에서 하니스 경로 6/6 pong |
| Backend | `POST https://server.codeium.com/exa.api_server_pb.ApiServerService/GetChatMessage` — **`application/connect+proto`** (CLI 3000.10.21 라이브 캡처). 언프레임 JSON은 HTTP **415**. `application/connect+json`은 200이지만 모든 모델에 가짜 `resource_exhausted`를 돌려준다(쿼터 소진이 아님). 요청 필드: `f1` metadata(`apiKey` 등), `f2` system, `f3*` `{uuid,kind=1,text}`, `f8` completion, `f10*` tools, `f15`/`f16` session, `f21` **effort variant** (`grok-4-6-high`; bare `grok-4-6`/`swe-2`는 `permission_denied`. 미지원 effort는 근접 허용값으로 snap — `swe-2-low` → `swe-2-medium`). 응답 `f9`=thinking, `f3`=정답. Status/models RPC만 JSON. `api_server_url`로 엔터프라이즈 호스트 override |
| Models API | `POST <server>/exa.api_server_pb.ApiServerService/GetCliModelConfigs` (계정 활성화 모델) + 로그인 시 캐시된 `team_settings.*.bin` protobuf(field 7 = 허용 모델) 병합. `snapshotDevinModelCache`로 vault 유저 캐시를 공유 config에 복사. 기본값: `adaptive`, `swe-2-high`, `swe-1.7-lightning`, `claude-sonnet-5-medium`, `gpt-5-6-sol-medium` |
| Usage | `POST <server>/exa.seat_management_pb.SeatManagementService/GetUserStatus` → `dailyQuotaRemainingPercent`/`weeklyQuotaRemainingPercent`(remaining → 반전), reset 시각, `availablePromptCredits` → `daily`/`weekly` 윈도우 + `prompt credits` |
| User Info | 같은 `GetUserStatus` 응답 → `planStatus.planInfo.planName`, `teamsTier` |
| Credential | **vault-only**: `/home/<u>/.local/share/devin/credentials.toml`의 `windsurf_api_key` 세션 토큰 (+ `api_server_url`). host XDG 파일은 읽지 않음 |
| Refresh | 컨테이너 안에서 `devin auth status` 실행 → 회전된 key adopt, `GetUserStatus` probe로 최종 검증 (401/403만 expired로 판정) |
| Vault login | `devin auth login` (`curl -fsSL https://cli.devin.ai/install.sh | bash`) |

---

## Cross-Provider 조합 가능성

- **Agent(frontend) × Backend 조합**: agent 어댑터 6종(claude, codex, grok, pi, agy/gemini, devin) × backend 어댑터 7종(claude, codex, grok, zai, agy/gemini, cursor, devin). Cursor frontend는 기존 grok/claude wire를 재사용. COMMON 요청/이벤트로 변환하므로 N×N 변환기 없이 모든 조합이 가능. tool calling·session continuity·Codex `multi_agent_v1` 네임스페이스도 전달됨.
- **Same-schema passthrough**: agent wire와 backend upstream이 같은 패밀리면 COMMON을 거치지 않고 auth/모델만 재작성해 바이트 파이프 (`src/proxy/wire-family.ts`, `src/proxy/passthrough.ts`). 적용 조합: claude→claude, codex→codex, agy→agy/gemini, grok/pi→grok/zai. 이미지·thinking signature·native tool·namespace가 보존되고 claude `count_tokens`는 upstream으로 전달됨. cursor/devin **백엔드**는 바이너리 와이어라 항상 COMMON. passthrough가 429/5xx면 COMMON으로 폴백.
- **예시**: `asx codex` 실행 → 모델 피커에서 `work.claude Claude Opus 4.8` 선택 → Codex UI로 Claude 구독 사용.
- **라이브 검증**: 2026-09-14 harness `[claude,codex,grok,cursor,devin]` × backend `[claude,codex,zai,grok,cursor,devin]` 66/66 PONG — [`MATRIX_LIVE_REPORT.md`](./MATRIX_LIVE_REPORT.md), 러너 `scripts/live-matrix.mjs`.
- **제약**: Cursor backend는 experimental(HTTP/2 + RE 기반 proto). Cursor frontend는 `agent-local` 바이너리 필요. Devin 백엔드 tool-call **응답** 프레임은 아직 디코딩하지 않음(요청 `f10`은 전송). zai는 frontend 없음, pi는 backend 없음, pi는 usage quota 없음. agy OAuth 추론은 same-schema passthrough 시 봉투 재작성만 하고, 비스트림 OAuth `:generateContent`는 COMMON 폴백.

## 참조 소스

| 영역 | 파일 |
|---|---|
| 제공자별 상세 | [`docs/providers/`](./providers/README.md) |
| Provider 어댑터 | `src/providers/{claude-code,codex,key-adapter,cursor,pi,agy,devin}.ts`, 레지스트리 `src/providers/index.ts` |
| Proxy wire 어댑터 | `src/proxy/adapters/{claude,codex,grok,zai,agy,cursor,devin}.ts`, 레지스트리 `src/proxy/adapters/index.ts` |
| Same-schema 분기 | `src/proxy/wire-family.ts` (패밀리 판정), `src/proxy/passthrough.ts` (rewrite + byte pipe) |
| 모델 카탈로그 | `src/proxy/models.ts`, `src/gateway/models.ts` |
| 게이트웨이 | `src/gateway/{server,token-manager,usage,quota-cache,stats}.ts` |
| Harness 실행/주입 | `src/cli-surface.ts`, `src/gateway/launch.ts`, `src/proxy/inject.ts` |
| Vault 로그인 | `src/docker/vault-login.ts`, `src/docker/credentials.ts`, `src/engine/harness-install.ts` |
