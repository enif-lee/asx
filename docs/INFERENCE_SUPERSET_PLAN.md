# 추론 섹션 CLIProxyAPI 상위호환 계획

> 2026-09 구현 당시의 설계·검증 기록이다. 아래 계정 선택 전략은 현재 `[auto]`와 별개다. 현재 [라우팅 정책](../ARCHITECTURE.md#auto-routing)과 [전송 경로](./PROXY_PROTOCOL.md#6-게이트웨이-분기)를 기준으로 한다.

> **상태:** 구현 완료, 실제 하네스 검증 완료 (2026-09-24 작성, 2026-09-25 구현). 진행 기록은 10절, 체크리스트는 11절.
> **대상 독자:** 이 대화의 맥락 없이 계획을 실행하는 에이전트. 이 문서만 읽고 작업을 시작할 수 있도록 썼습니다.
> **기준 버전:** asx `90572f6` (main), CLIProxyAPI `2430354` (2026-09-23, `~/personal/CLIProxyAPI`)

## 0. 요약

asx 게이트웨이의 **추론 표면**(에이전트가 호출하는 API)을 CLIProxyAPI의 상위호환으로 만듭니다. CLIProxyAPI가 클라이언트에 제공하는 추론 경로는 asx에서도 모두 **같은 경로, 같은 의미**로 동작해야 합니다. asx에만 있는 기능은 그대로 유지합니다.

- **포함:** 추론 경로 전부(웹소켓, Codex 별칭, Gemini 부가 경로, compact), 모델 이름 문법, 인바운드 API 키, 다중 계정 분산과 쿨다운, 스트리밍 keepalive, 페이로드 규칙, 미디어(이미지·비디오·realtime·live·interactions)
- **유지:** Cursor·Devin 백엔드, Devin 인바운드(`/exa.*`), 네이티브 툴 표준(`docs/NATIVE_TOOLS.md`), Z.AI, vault 격리, 사용량 히스토리, 가상 모델 ID(`demo1.codex GPT 5.6 Sol`)
- **제외:** 관리 API(`/v0/management/*`), `config.yaml`, `~/.cli-proxy-api` 인증 파일 호환, Quotio 통합. **Quotio와는 통합하지 않기로 결정했습니다.**
- **완료 판정:** 새 호환성 체크 스크립트(0단계)가 CLIProxyAPI 기준선과 같은 결과를 내고, 실제 하네스(Claude Code, Codex CLI HTTP·WS, Gemini CLI, OpenCode) 대화가 통과하면 완료로 봅니다.

## 1. 확정된 결정 사항

| # | 항목 | 결정 | 구현 시 주의 |
|---|---|---|---|
| D1 | 모르는 모델 | 폴백하지 않고 `model_not_found` 오류 반환 | **확인 필요:** 결정 당시 "CLIProxyAPI와 동일한 404"로 알았지만, 실제 CLIProxyAPI는 **HTTP 400**을 반환합니다(`sdk/api/handlers/handlers_routing.go:202-218`). body 형식은 CLIProxyAPI와 똑같이 맞추고, 상태 코드는 `gateway.json`의 `routing.unknownModelStatus`(기본 404, 400 선택 가능)로 둡니다. 기본값을 400으로 바꿀지는 사용자에게 한 번 확인하세요 |
| D2 | API 키 적용 범위 | 추론, `/api/*`, 대시보드 전부. `/healthz`·`/health`만 예외 | 키 목록이 비어 있으면 지금처럼 인증을 끕니다(기본). 호스트 쪽 클라이언트(CLI, 메뉴바, 대시보드, 하네스 주입)를 모두 고쳐야 합니다 |
| D3 | 계정 선택 기본 전략 | `priority` (현재 동작 유지) | CLIProxyAPI 기본값은 `round-robin`이지만 asx는 바꾸지 않습니다. 다른 전략은 설정으로만 켭니다 |
| D4 | 미디어 범위 | 이미지, 비디오, realtime, live, interactions 전부 포함 | 7단계. 대응하는 백엔드(Codex, xAI, Gemini API 키)가 없으면 교차 변환하지 않고 명확한 오류를 반환합니다 |
| D5 | 진행 방식 | 단계별로 커밋을 나누고, 단계마다 전체 테스트, `tsc`, 호환성 체크, 실제 하네스를 확인 | 3절 작업 규칙 참고 |

## 2. 배경: 현재 구조

### 2.1 요청 흐름

게이트웨이는 Docker 컨테이너 `asx-vault` 안에서 `node /app/dist/asx-gateway.mjs`로 돌고, 호스트의 `127.0.0.1:8080`으로 공개됩니다. 요청 흐름은 이렇습니다.

1. `src/gateway/server.ts` `startGatewayServer()` (:133)가 `http.createServer` (:178)로 서버를 만듭니다. **`upgrade` 리스너는 없습니다.**
2. 경로 판별 순서:
   - `/healthz`, `/health` (:194)
   - 대시보드: `tryServeDashboard` (:212, 구현 `dashboard-static.ts:49`)
   - `/api/*` (:217-430)
   - `/(v1/|v1beta/)?models/?$` (:432)
   - Devin `/exa.*` (:456)
   - `/v1/responses/compact` (:498)
   - `/v1/messages/count_tokens` (:534)
   - 추론 정규식 (:575-581): `responses`, `messages`, `chat/completions`, `completions`, `(v1beta/)?models/X:(stream)?generateContent`
   - 그 밖은 404 (:583)
3. 추론은 두 경로로 갈립니다.
   - **passthrough** (:643-694): 같은 wire면 `src/proxy/passthrough.ts` `rewritePassthrough()` (:59)로 URL·인증·모델만 바꾸고 `pipeUpstreamResponse()` (:313)로 바이트를 흘립니다. 429 또는 500-504(:666)가 오면 COMMON으로 폴백합니다(:681).
   - **COMMON** (:696-840): `pickAgent`/`pickBackend` → `agent.parseRequest` → `backend.buildRequest` → `fetchUpstreamWithRetry` (`src/proxy/server.ts:535`) → 스트림 쓰기(:753-809) 또는 논스트림 응답(:810-840).
4. 모델과 계정은 `resolveTarget` (:98)이 `parseModelRoute` (`src/gateway/models.ts:184`)로 정합니다. **해석에 실패하면** `opts.defaultProfile` → `'personal.codex'` → `getActive('codex')` → `getActive('claude')` → `stored[0]` → `'default'` 순으로 **조용히 폴백**합니다(D1로 제거할 대상).
5. 요청 기록은 `finishRequest` (:626-639) → `GatewayStatsManager.recordRequest` (`src/gateway/stats.ts:40`)입니다.

### 2.2 asx 파일 지도 (이번 작업과 관련된 것만)

| 파일 | 역할 | 주요 심볼 |
|---|---|---|
| `src/gateway/server.ts` | 게이트웨이 HTTP 서버와 경로 판별 | `startGatewayServer` :133, `detectSourceProvider` :76, `resolveTarget` :98, compact :498, count_tokens :534, models :432-450 |
| `src/gateway/models.ts` | 가상 모델 ID, 모델 이름 해석 | `presentedModelLabel` :55, `visibleVirtualModels` :75, `defaultHarnessProfile` :91, `buildVirtualModelsFrom` :98, `splitModelDecoration` :170, `parseModelRoute` :184 |
| `src/proxy/model-id.ts` | effort 접미사 | `KNOWN_EFFORTS` :2, `splitEffortSuffix` :7 |
| `src/gateway/route-priority.ts` | 모델 패밀리별 백엔드 우선순위 | `ROUTE_FAMILIES` :6, 정책 타입 :19, `detectFamily` :66, `routePriorityPath` :118, `prefForModel` :139, `preferProvider` :183, `backendRank` :200, `isBackendEnabled` :207 |
| `src/gateway/model-catalog.ts` | 모델 공개 여부(출시 6개월) | `RELEASED` :5, `isModelEnabled` :81, `setModelEnabled` :92 |
| `src/gateway/claude-ratelimit.ts` | Claude 전용 쿨다운 | `claudeHeadersReject` :55, `claudeRateLimitResetMs` :69, 쿨다운 Map :98, `claudeAccountCooledUntil` :104, `noteClaudeRateLimit` :118, `clearClaudeCooldowns` :128 |
| `src/proxy/server.ts` | 업스트림 호출과 재시도 | `RETRYABLE_STATUS` :455 `{408,429,500,502,503,504}`, `FATAL_STATUS` :459, TTFB 타임아웃 :501(`ASX_PROXY_TTFB_TIMEOUT_MS`, 300초), `fetchUpstreamWithRetry` :535(4회, 지수 백오프, `Retry-After` 존중, 401이면 `onAuthRefresh` 1회 :605-614) |
| `src/proxy/passthrough.ts` | 같은 wire 통과 | `rewritePassthrough` :59, `rewriteClaude` :84, `rewriteCodex` :162, `rewriteAgy` :199, `rewriteChat` :235, `rewriteGrokResponses` :261, `pipeUpstreamResponse` :313, `createSseUnwrapper` :367, `UsageSniffer` :415 |
| `src/proxy/wire-family.ts` | wire 패밀리 | `WireFamily` :11, `wireFamilyForProvider` :14, `wireFamilyForPath` :28, `sameWireFamily` :43, `providerServesFamily` :54 |
| `src/proxy/types.ts` | COMMON 형식 | `CommonRequest` :57, `CommonUsage` :89, `CommonEvent` :100, `CommonResponse` :110, `AgentAdapter` :119, `BackendAdapter` :136, `StreamCtx` :168 |
| `src/proxy/adapters/util.ts` | SSE 헬퍼 | `sseData`, `sseEvent`, `sseHeaders` :6-14 |
| `src/proxy/adapters/codex.ts` | Codex | `CODEX_URL` :20(`https://chatgpt.com/backend-api/codex/responses`), `codexAuthFromCred` :22, `codexBackend` :180, `codexAgent` :434 |
| `src/proxy/adapters/agy.ts` | Antigravity(Gemini) | `agyBackend` :483, 업스트림 `v1internal:streamGenerateContent?alt=sse` :518 |
| `src/proxy/adapters/grok.ts` | Grok | `GROK_URL` :102(`cli-chat-proxy.grok.com`), `api.x.ai` :127, `grokBackend` :135 |
| `src/proxy/adapters/index.ts` | 어댑터 레지스트리 | `pickAgent`/`pickBackend` :42-43 |
| `src/gateway/dispatch.ts` | Devin RPC용 COMMON 실행 | `runCommonInference` :8 |
| `src/proxy/inject.ts` | 하네스 환경 주입 | `injectProxyEndpoint` :49 (하네스별 표는 5단계 3절) |
| `src/gateway/launch.ts` | 게이트웨이용 하네스 실행 | `setupAgentProxyEnv` :18 |
| `src/usage-store.ts` | 호스트 CLI → 게이트웨이 HTTP | base URL :41, `call()` :48, `/api/usage/cache` :66, `/api/usage/snapshot` :75, `/api/usage/history` :95 |
| `desktop/main.swift` | 메뉴바 앱 | `/healthz` :145, `/api/usage?cached=1` :182, `gatewayPort()` :527, `/dashboard` :533 |
| `dashboard/src/lib/api.ts` | 대시보드 SPA fetch | `fetchHealth` :13, `fetchUsage` :29, `fetchStatsSummary` :55, `fetchStats` :73, `fetchModelGroups` :79, `saveRoutePriority` :89, `preferBackend` :99 |
| `src/gateway/request-log.ts` | 요청 기록 스키마 | `RequestRecord` :21, `requests` 테이블 :107 |
| `src/utils/platform.ts` | 설정 디렉터리 | `getAsxConfigDir` :55 (macOS `~/Library/Application Support/asx`, 컨테이너 `/root/.config/asx`로 바인드 마운트) |
| `src/docker/container.ts` | vault 컨테이너 | `buildVaultRunArgs` :372, `ensureVaultRunning` :430(dist mtime이 바뀌면 `docker restart`, :462-467) |
| `docs/PROXY_PROTOCOL.md` | 프록시 설계 원칙 | 원칙 5 :43, "명시적 비범위" :315-325 (6·7단계를 하면서 갱신) |

### 2.3 CLIProxyAPI 참조 지도

모든 경로는 `~/personal/CLIProxyAPI/` 아래입니다. 구현하기 전에 해당 파일을 직접 읽으세요. 동작을 맞추는 기준은 이 코드입니다.

| 기능 | 참조 |
|---|---|
| 경로 등록 | `internal/api/server_routes.go` `setupRoutes` :42. `/v1` 그룹 :62-83, realtime :85-100, `/openai/v1` :102-108, `/backend-api/codex` :111-118, `/v1beta` :121-128 |
| `/v1/models` 형식 판별 | `server_routes.go` `unifiedModelsHandler` :591, `isAnthropicModelsRequest` :580 |
| Codex 카탈로그 형식 | `sdk/api/handlers/openai/codex_client_models.go:8`, `internal/client/codex/models/models.go:61`, 템플릿 `internal/registry/codex_client_models.go:51` |
| Claude 모델 목록 형식 | `internal/client/claude/models/models.go:40` |
| Gemini 핸들러 | `sdk/api/handlers/gemini/gemini_handlers.go`: 목록 :50, 단일 조회 :82, `GeminiHandler` :129(액션 분기 :156-163), `alt` 처리 :175-350 |
| 인바운드 인증 | `internal/access/config_access/provider.go:55`, 오류 `sdk/access/errors.go:65,69`, 응답 형식 `internal/api/server_middleware.go:159-199` |
| thinking 접미사 | `internal/thinking/suffix.go` `ParseSuffix` :23, `apply.go` `parseSuffixToConfig` :408, 우선순위 :256-259, 레벨↔예산 표 `convert.go:12-21`, 프로바이더별 적용 `internal/thinking/provider/*/apply.go` |
| prefix/별칭/제외 | `sdk/cliproxy/service_models.go` `applyModelPrefixes` :622, `applyExcludedModels` :574; `sdk/cliproxy/auth/oauth_model_alias.go` :97, :388; `conductor_models.go` :700, :714 |
| 모르는 모델 오류 | `sdk/api/handlers/handlers_routing.go:202-218` |
| 계정 선택 전략 | `sdk/cliproxy/auth/selector.go`: RR `Pick` :614, WRR :673, fill-first :812, 세션 고정 :912/:973, 세션 키 우선순위 :1587-1601; `sdk/cliproxy/session/info.go:50` |
| 쿨다운 | `sdk/cliproxy/auth/conductor_cooldown.go` `MarkResult` :743, 429 :868; 백오프 `conductor_refresh.go:35-37`, `nextQuotaCooldown` :2281 |
| 리셋 시각 파싱 | Codex `internal/runtime/executor/codex_executor_terminal.go:424`; Gemini `helps/json_retry_helpers.go:26`; Claude `helps/claude_ratelimit.go:140,278` |
| 재시도 | `internal/config/config.go:84-93`; `conductor_execution.go:121,181,234,465`; `conductor_selection.go:1075,1326` |
| 스트리밍 | 설정 `internal/config/sdk_config.go:65-89`; SSE keepalive `sdk/api/handlers/stream_forwarder.go:75`; 논스트림 keepalive `handlers.go:593`; bootstrap 재시도 `handlers_stream.go:540-570`; `GetAlt` `handlers.go:453` |
| 페이로드 규칙 | 설정 `internal/config/config_types.go:393-435`; 적용 `helps/payload_helpers.go:37`, glob `:983` |
| Responses WS | `sdk/api/handlers/openai/openai_responses_websocket.go` (상수 :29-43, close code :69-104, ping :154, 루프 :405, 직결 :374-382/:486, 업그레이드 헤더 :886, 409 :900), `_requests.go` (정규화 :30-50, :108, :249, :357), `_prewarm.go` :17/:86, `_forward.go` :580 |
| compact | 핸들러 `openai_responses_handlers.go` `Compact` :611; Codex `codex_executor_execute.go:23,252`; Antigravity 로컬 `internal/runtime/executor/helps/antigravity_compaction.go`; xAI 업스트림 `xai_executor_execute.go:144`, `xai_executor_request.go:262`, `xai_executor_stream.go:23` |
| 이미지 | `sdk/api/handlers/openai/openai_images_handlers.go` (모델 검사 :226/:261, 분기 :665-679, xAI :1157, 라우팅 :1173, 응답 :1121/:1745, 스트림 :1497/:1788); Codex 실행 `codex_openai_images.go:87,481`; xAI `xai_executor.go:39` |
| 비디오 | `sdk/api/handlers/openai/openai_videos_handlers.go` (모델 :197-227, 상태 매핑 :677, 생성 :692/:529, 조회 :773, 콘텐츠 :823, 네이티브 :728, 캐시 TTL :45/:69); `xai_executor_media.go:92-97` |
| realtime/live | `internal/client/codex/live/`: `live.go` :31/:183, `websocket.go` :24/:252, `sideband.go` :30/:533, `client_secret.go` :21-24/:208/:233/:368, `capabilities.go:141` |
| interactions | `sdk/api/handlers/gemini/interactions_handlers.go:93` (:18, :73), `handlers_routing.go:60`, `gemini_executor.go:403,485` |
| alpha search | `server_routes.go` `codexAlphaSearch` :334, 업스트림 :438 |

## 3. 작업 규칙 (모든 단계 공통)

1. **설계 원칙을 지킵니다.** `docs/PROXY_PROTOCOL.md` 2절이 기준입니다. 특히 중요한 두 가지:
   - 어댑터는 자기 wire ↔ COMMON만 압니다. 프로바이더 쌍별 converter를 만들지 않습니다.
   - 같은 wire는 COMMON을 거치지 않습니다.
   - 이번 작업의 새 기능(접미사, 페이로드 규칙, keepalive)은 **passthrough와 COMMON 두 경로 모두**에 적용되어야 합니다.
2. **기본 동작을 보존합니다.** 새 설정 항목의 기본값은 모두 현재 동작과 같아야 합니다. 예외는 D1(모르는 모델 오류) 하나이고, 이것만 의도된 동작 변경입니다.
3. **가상 모델 ID 회귀 금지.** `demo1.codex GPT 5.6 Sol` 형식, `[effort=…]`, `-high`, `account:model`, `account--model`, `claude-asx-` 접두사, `X-ASX-Profile` 헤더 라우팅은 전부 지금처럼 동작해야 합니다. `src/gateway/models.test.ts`를 먼저 읽고 기존 케이스를 지키세요.
4. **stats.sqlite 단일 작성자 규칙.** 게이트웨이가 도는 동안 `stats.sqlite`에 쓰는 것은 게이트웨이뿐입니다(`src/usage-store.ts:1-7`, 커밋 `3bcf9e6`). 호스트 쪽 코드가 DB를 직접 열면 안 됩니다. 새 기록 항목이 생기면 게이트웨이 안에서 기록합니다.
5. **검증 명령:**
   - `npm test`: vitest, `fileParallelism:false`
   - `npx tsc --noEmit`
   - `npm run build`
   - `asx restart`: 게이트웨이 반영. dist mtime이 바뀌면 `ensureVaultRunning`이 컨테이너를 재시작합니다. `dist`는 `/app/dist`에 읽기 전용으로 바인드 마운트됩니다
   - 실제 하네스 확인은 `asx run <harness> <profile>` 계열로 합니다
6. **테스트 방식:**
   - 게이트웨이 테스트는 `startGatewayServer({port:0, getCredential, stats})`로 실제 서버를 띄우고, `globalThis.fetch`를 스텁해 가짜 업스트림을 만듭니다. `providerFetch`는 스텁된 전역 fetch를 따릅니다(`src/proxy/http-transport.ts:60`).
   - 예시는 `src/gateway/inference.test.ts:14-38`에 있습니다. 새 테스트도 이 패턴을 따르세요.
7. **커밋:** Conventional Commits 영어 한 줄(`feat(gateway): …`, `fix(proxy): …`). 한 커밋에 한 기능을 담고, 단계 안에서도 항목별로 나눕니다.
8. **문서:** `docs/` 설계 문서는 한국어로 씁니다. 각 단계가 끝나면 이 문서 11절 체크리스트를 갱신하고, 범위가 바뀌면 `docs/PROXY_PROTOCOL.md`의 원칙 5(:43)와 비범위 목록(:315-325)을 고칩니다.
9. **컨테이너 경로:** 게이트웨이 코드는 컨테이너 안에서 돕니다. 설정 파일 경로는 `getAsxConfigDir()`를 쓰면 호스트와 컨테이너 양쪽에서 같은 파일을 가리킵니다(바인드 마운트). 호스트 절대 경로를 하드코딩하지 마세요.

## 4. 격차 전체 표

| 영역 | CLIProxyAPI | asx 현재 | 단계 |
|---|---|---|---|
| `/backend-api/codex/responses` (GET·POST), `/responses/compact`, `/alpha/search` | ✅ | ❌ | 1 |
| `POST /v1/alpha/search` | ✅ | ❌ | 1 |
| Gemini `:countTokens` | ✅ | ❌ (404) | 1 |
| `GET /v1beta/models/{m}` | ✅ | ❌ (목록만) | 1 |
| `/v1/models`의 `claude-cli` UA, `?client_version=`, Grok UA 형식 | ✅ | `anthropic-version` 헤더만 | 1 |
| `streamGenerateContent`의 `alt` 유무 | ✅ | 확인 필요 | 1 |
| Codex가 아닌 백엔드의 compact | Antigravity는 로컬, xAI는 업스트림, 나머지는 501 | 404 | 1 |
| `compaction_trigger` 인라인 항목 | Antigravity, xAI | ❌ | 1 |
| `model(high)`, `model(8192)` | ✅ | ❌ | 2 |
| `prefix/model` | ✅ | ❌ (`:`, `--`만) | 2 |
| 별칭, 제외 모델 | ✅ | ❌ | 2 |
| 모르는 모델 오류 | 400 `model_not_found` | 조용한 폴백 | 2 |
| 인바운드 API 키 | ✅ | ❌ | 3 |
| 전 프로바이더 쿨다운 | ✅ | Claude만 | 4 |
| 계정 분산 전략, 세션 고정 | ✅ | ❌ | 4 |
| 계정을 넘기는 재시도 | ✅ | ❌ (같은 계정 재시도만) | 4 |
| SSE keepalive, 논스트림 keepalive, bootstrap 재시도 | ✅ | ❌ | 5 |
| 페이로드 default·override·filter | ✅ | ❌ | 5 |
| `GET /v1/responses` 웹소켓 | ✅ | ❌ | 6 |
| 이미지 generations·edits | ✅ | ❌ | 7 |
| 비디오 | ✅ | ❌ | 7 |
| `/v1beta/interactions` | ✅ | ❌ | 7 |
| realtime, live | ✅ | ❌ | 7 |
| AI Studio `/v1/ws` | ✅ | ❌ | 범위 밖 |

## 5. 단계별 작업

각 단계는 **목표 → 현재 코드 → CLIProxyAPI 참조 → 설계 → 바꿀 파일 → 수용 기준 → 테스트** 순서로 썼습니다.

---

### 0단계: 공통 기반

#### 0.1 게이트웨이 설정 파일 `gateway.json`

**목표:** 이번 작업에서 생기는 설정을 한 파일에 모읍니다. 기존 설정(`route-priority.json`, `models.json`, 환경변수)은 옮기지 않습니다.

**설계:**
- 위치는 `path.join(getAsxConfigDir(), 'gateway.json')`이고, 환경변수 `ASX_GATEWAY_CONFIG`로 바꿀 수 있게 합니다.
- 새 모듈은 `src/gateway/gateway-config.ts`입니다. zod(`^4.4.3`, 이미 의존성) 스키마로 검증하고, 모든 필드에 기본값을 둡니다.
- **다시 읽기:** Docker Desktop(macOS)의 바인드 마운트에서는 `fs.watch` 이벤트가 오지 않을 수 있습니다. 요청이 올 때 `stat`의 mtime을 보되, 1초 캐시를 두는 방식으로 합니다. `fs.watch`는 있으면 쓰는 보조 수단으로만 둡니다.
- **검증 실패:** 마지막으로 성공한 설정을 유지하고 오류를 로그로 남깁니다. 파일이 없으면 기본값을 씁니다.
- **접근:** `getGatewayConfig(): GatewayConfig`(동기, 캐시)를 제공합니다. 테스트에서는 `startGatewayServer` 옵션으로 설정 객체를 주입할 수 있게 합니다.

**스키마 초안(모든 필드 선택, 기본값은 현재 동작):**

```jsonc
{
  "apiKeys": [],                       // 3단계. 비어 있으면 인증 끔
  "routing": {
    "strategy": "priority",            // 4단계. priority | fill-first | round-robin | weighted
    "unknownModelStatus": 404,         // 2단계. 404 | 400 (D1)
    "sessionAffinity": { "enabled": false, "ttlSeconds": 3600 },
    "weights": { "demo1.codex": 2 }       // weighted 전략용, 계정명 → 가중치
  },
  "retry": {
    "requestRetry": 0,                 // 계정을 넘기는 추가 재시도 횟수
    "maxRetryAccounts": 0,             // 0이면 후보 전부
    "maxRetryIntervalSeconds": 30      // 이보다 긴 쿨다운은 기다리지 않음
  },
  "cooldown": { "disabled": false, "transientSeconds": 30 },
  "streaming": {
    "keepaliveSeconds": 0,             // 0이면 끔
    "nonStreamKeepaliveSeconds": 0,
    "bootstrapRetries": 0
  },
  "aliases": { "sonnet": ["claude-sonnet-4-6"] },
  "excludedModels": { "*": [], "demo1.codex": ["gpt-5.4-mini*"] },
  "payload": { "default": [], "override": [], "filter": [] }
}
```

**바꿀 파일:** `src/gateway/gateway-config.ts`(새 파일), `src/gateway/gateway-config.test.ts`(새 파일), `src/gateway/server.ts`(옵션 주입)

**수용 기준:**
- 파일이 없거나 비어 있어도 기존 테스트가 모두 통과합니다.
- 잘못된 JSON을 넣으면 이전 설정을 유지하고 로그를 남깁니다.
- 파일을 고치면 1초 안에 다음 요청부터 반영됩니다.

#### 0.2 호환성 체크 스크립트

**목표:** 진행 상황과 완료를 숫자로 판단합니다. 같은 스크립트를 CLIProxyAPI에 돌려서 기준선을 만듭니다.

**설계:**
- 파일은 `scripts/compat-check.mjs`입니다. 기존 `scripts/*.mjs` 관례를 따라 Node만으로 실행합니다.
- 인자: `--base-url`(기본 `http://127.0.0.1:8080`), `--key`, `--model-claude`, `--model-codex`, `--model-gemini`, `--only <tag>`, `--json`.
  - 모델 인자로 asx와 CLIProxyAPI의 서로 다른 모델 이름 체계를 흡수합니다.
- 케이스 형식: `{id, tag, method, path, headers, body, expect: {status, contentType, bodyShape, streamTerminator}}`.
  - `bodyShape`는 필수 키 경로 목록입니다(예: `['object','data.0.id']`).
  - `streamTerminator`는 `data: [DONE]`, `event: message_stop`, `response.completed`, Gemini 마지막 청크의 `finishReason` 중 하나입니다.
- 결과는 케이스별 `PASS/FAIL/SKIP` 표와 요약입니다. `--json`이면 `{id, status, detail}` 배열을 출력합니다.
- 기준선은 `docs/compat-baseline.json`에 커밋합니다. 방법: CLIProxyAPI를 `-config`로 8317에서 띄우고 `--base-url http://127.0.0.1:8317`로 실행합니다.

**케이스 목록(최소):**

| tag | 케이스 |
|---|---|
| models | `GET /v1/models`: OpenAI 형식, `anthropic-version` 헤더, `User-Agent: claude-cli/…`, `?client_version=0.155.0`, `GET /v1beta/models`, `GET /v1beta/models/{m}`, 존재하지 않는 `{m}`이면 404 |
| chat | `/v1/chat/completions` 스트림과 논스트림, `/v1/completions` |
| messages | `/v1/messages` 스트림과 논스트림, `/v1/messages/count_tokens` |
| responses | `/v1/responses` 스트림과 논스트림, `/v1/responses/compact`(Codex와 비Codex 모델), `/backend-api/codex/responses`, `/backend-api/codex/responses/compact` |
| gemini | `:generateContent`, `:streamGenerateContent?alt=sse`, `alt` 없는 `:streamGenerateContent`, `:countTokens` |
| naming | `model(high)`, `model(8192)`, `account/model`, 별칭, 모르는 모델 오류 형식 |
| auth | 키 없음이면 401 `Missing API key`, 틀린 키면 401 `Invalid API key`, 네 가지 전달 방식, `/healthz`는 인증 없이 통과 (`--key`를 줬을 때만 실행) |
| ws | `GET /v1/responses` 업그레이드 후 `response.create` 왕복, 후속 `response.create` |
| media | 이미지 생성, 비디오 생성과 조회, interactions, realtime client_secret (`--only media`일 때만 실행, 비용 발생) |

**수용 기준:**
- asx 현재 상태에서 실행해 FAIL 목록이 4절 격차 표와 일치합니다.
- CLIProxyAPI 기준선 파일이 커밋되어 있습니다.

---

### 1단계: 경로 표면

#### 1.1 Codex 별칭과 alpha search

**목표:** Codex의 `chatgpt_base_url`을 asx로 향하게 해도 동작하게 합니다.

**CLIProxyAPI:**
- 별칭은 `server_routes.go:111-118`에서 `GET|POST /responses`, `POST /responses/compact`, `POST /alpha/search`를 등록합니다.
- alpha search(`:334`)는 `https://chatgpt.com/backend-api/codex/alpha/search`(`:438`)로 전달하고, body의 `id`를 `X-Session-ID`로 씁니다.

**설계:**
- `server.ts`에서 경로 판별 전에 `urlPath`를 정규화합니다. `/backend-api/codex/responses[/compact]`는 `/v1/responses[/compact]`로 봅니다. GET 업그레이드는 6단계에서 처리합니다.
- `/v1/alpha/search`와 `/backend-api/codex/alpha/search`는 Codex 계정 자격증명으로 업스트림에 그대로 전달합니다.
  - 계정 선택은 `X-ASX-Profile` 헤더를 우선하고, 없으면 Codex 계정 중 priority 1순위를 씁니다.
  - `fetchUpstreamWithRetry`와 401 갱신을 거칩니다.
  - Codex 계정이 없으면 `{"error":{"message":"alpha search requires a codex account","type":"invalid_request_error"}}`와 400을 반환합니다.
- **같이 고칠 것:** 지금 compact(:498-532)는 일반 `fetch`로 `${CODEX_URL}/compact`를 호출하고, 재시도와 토큰 갱신이 없습니다. 이 경로를 `fetchUpstreamWithRetry`와 `onAuthRefresh`로 옮깁니다.

**바꿀 파일:** `src/gateway/server.ts`, `src/proxy/adapters/codex.ts`(alpha search URL 헬퍼)

**수용 기준:**
- `/backend-api/codex/responses`가 `/v1/responses`와 같은 결과를 냅니다.
- alpha search가 200을 반환하고 요청 로그에 기록됩니다.

#### 1.2 Gemini `:countTokens`와 단일 모델 조회

**CLIProxyAPI:**
- `GeminiHandler`(`gemini_handlers.go:129`)는 액션을 `:`로 나눠 `generateContent`, `streamGenerateContent`, `countTokens`로 보냅니다(:156-163). 콜론이 정확히 하나가 아니면 404 `"<path> not found."`입니다.
- 단일 조회(:82)는 `models/` 접두사가 붙은 모델 객체를 반환합니다. 없으면 404 `{"error":{"message":"Not Found","type":"not_found"}}`입니다.

**설계:**
- `server.ts:575-581` 정규식에 `:countTokens`를 추가합니다. 처리는 `/v1/messages/count_tokens` 구조(:534-572)를 재사용합니다.
  - 대상 wire가 agy면 업스트림 `countTokens`를 호출합니다. `agy.ts`의 Code Assist 엔드포인트를 기준으로 하고, 실제 URL은 `src/proxy/agy-codeassist.ts`를 확인하세요.
  - 그 밖이면 `estimateAnthropicInputTokens`(`src/proxy/server.ts:289`)를 공통 추정기로 일반화해, `{"totalTokens": N}`을 반환합니다.
- `GET /v1beta/models/{m}`: 목록 경로(:432) 정규식을 넓히고, 목록에서 찾은 항목 하나를 Gemini 형식으로 반환합니다.
  - 형식: `name: "models/<id>"`, `displayName`, `description`, `supportedGenerationMethods: ["generateContent","streamGenerateContent","countTokens"]`
  - 없으면 CLIProxyAPI와 같은 404 body를 씁니다.

**수용 기준:** Gemini CLI가 시작할 때 모델 조회와 토큰 계산에서 404를 받지 않습니다.

#### 1.3 `/v1/models` 형식 판별

**CLIProxyAPI 순서**(`unifiedModelsHandler` :591):
1. Grok shell UA → grok 형식
2. `?client_version=` → Codex 카탈로그 `{"models":[{slug, display_name, context_window, visibility, …}]}`
3. `Anthropic-Version` 헤더 또는 UA가 `claude-cli`로 시작 → Claude 형식 `{data, has_more:false, first_id, last_id}`
4. 그 외 → OpenAI 형식

**asx 현재**(`server.ts:435-450`): `v1beta` 경로면 Gemini, `anthropic-version`이면 Claude, 그 외는 OpenAI입니다. UA는 보지 않습니다.

**설계:**
- 판별 함수 `selectModelsFormat(req, urlPath)`를 따로 빼서 단위 테스트합니다.
- `claude-cli` UA를 추가하고, Claude 형식에 `has_more`, `first_id`, `last_id`를 채웁니다.
- `?client_version=`이면 Codex 카탈로그 형식으로 응답합니다.
  - asx는 이미 Codex 하네스에 `models.json` 카탈로그를 써 넣고 있습니다(`inject.ts:87` 근처). 같은 생성 로직을 재사용하세요.
  - 필드 목록은 CLIProxyAPI 템플릿(`internal/registry/codex_client_models.go:51`)과 대조합니다.
- Grok UA 형식은 `server_routes.go`에서 UA 문자열과 형식을 확인한 뒤 맞춥니다.
- OpenAI 형식에는 `object: "model"`과 `created`를 추가합니다(CLIProxyAPI 필드). asx 전용 필드(`display_name`, `real_model`, `provider`)는 유지합니다.

**수용 기준:** 네 가지 요청 형태 각각에 대해 호환성 체크의 `bodyShape`가 통과합니다.

#### 1.4 `streamGenerateContent`의 `alt`

**CLIProxyAPI:** `GetAlt`(`handlers.go:453`)는 `alt`와 `$alt`를 읽고, `alt=sse`를 `""`로 봅니다.
- `""`: 청크마다 `data: <json>\n\n`, 오류는 `event: error\ndata: …`
- 그 밖: 원본 청크를 그대로 보내고 keepalive는 끕니다

**설계:**
- asx의 Gemini 에이전트 출력(`agy.ts`의 agent 쪽 스트림 포맷)이 `alt`가 없을 때 어떤 형식으로 나가는지 먼저 확인합니다.
- Google 공식 API는 `alt`가 없으면 JSON 배열 스트림(`[`, `{…}`, `,`, `]`)을 보냅니다. CLIProxyAPI의 실제 출력 바이트를 호환성 체크로 비교해 같게 맞춥니다.
- `$alt`도 받습니다.

#### 1.5 Codex가 아닌 백엔드의 compact와 `compaction_trigger`

**목표:** `/v1/responses/compact`가 모든 백엔드에서 동작하게 합니다. 이 부분은 CLIProxyAPI보다 넓은 **상위호환**입니다(CLIProxyAPI는 Claude와 Gemini에서 501).

**CLIProxyAPI:**
- **핸들러** `Compact`(`openai_responses_handlers.go:611`): `stream:true`면 400이고, 그 밖이면 `alt="responses/compact"`로 실행합니다.
- **Codex:** `baseURL + /responses/compact`로 보냅니다.
- **xAI:** `https://api.x.ai/v1/responses/compact`로 업스트림 compact를 호출합니다(`xai_executor_execute.go:144`). cli-chat-proxy는 쓰지 않습니다. `tools`, 샘플링 필드, `compaction_trigger`를 제거하고 보냅니다.
- **Antigravity(로컬 요약)**, `helps/antigravity_compaction.go`:
  - 요약 요청: 기존 입력 끝에 user 메시지로 아래 프롬프트를 붙입니다(:62).
    > Please provide a concise and comprehensive summary of the preceding conversation and task progress so far, including user goals, key findings, actions taken, and current status, so that work can continue smoothly.
  - 보내기 전에 `stream`, `tools`, `tool_choice`, `previous_response_id`, `parallel_tool_calls`, `additional_tools`, `truncation`, `metadata`를 지웁니다.
  - 결과 항목: `{"type":"compaction","status":"completed","id":"cmp_ag_compact_<ns>","encrypted_content":"<capsule>"}`. 논스트림 응답 객체의 `object`는 `response.compaction`(:351)입니다.
  - capsule: `cpa-ag-compact-v1:` + base64url(AES-256-GCM(nonce‖ct)). 키는 sha256("CLIProxyAPI"), 평문은 `{summary, model, created_at}`입니다.
  - 다음 요청에서는 `ExpandAntigravityCompactionCapsules`(:185)가 compaction 항목을 developer 메시지 `"Context summary from previous turns:\n" + summary`로 바꿉니다.
  - 인라인 `compaction_trigger` 항목이 들어오면 스트림으로도 같은 요약을 만듭니다. 이벤트 순서는 created → in_progress → output_item.added → output_item.done → completed(:292)입니다.

**설계(asx):**
- **Codex 계정:** 지금처럼 업스트림 compact를 호출합니다(1.1에서 재시도를 붙인 상태).
- **Grok 계정 중 `api.x.ai` 자격증명이 있는 경우:** 업스트림 compact를 호출합니다. 불가능하면 로컬 요약으로 갑니다.
- **그 밖의 모든 백엔드(Claude, agy, Cursor, Devin, Z.AI, 구독 Grok):** 로컬 요약을 합니다.
  1. 들어온 Responses body를 COMMON으로 파싱합니다(`codexAgent.parseRequest`).
  2. 위 프롬프트를 user 메시지로 덧붙이고, 툴과 스트림 관련 필드를 지운 뒤, 대상 백엔드로 **논스트림** 추론을 한 번 실행합니다.
  3. 텍스트 결과를 capsule로 봉인해 compaction 항목으로 반환합니다.
- **asx capsule 형식:** `asx-compact-v1:` + base64url(JSON `{summary, model, account, created_at}`).
  - 암호화는 하지 않습니다. 자격증명이 아니고, 클라이언트 쪽에 있는 대화 내용의 요약일 뿐이기 때문입니다.
  - CLIProxyAPI capsule(`cpa-ag-compact-v1:`)도 **읽기만** 지원합니다. 같은 키로 복호화하면 CLIProxyAPI에서 넘어온 세션도 이어갈 수 있습니다.
- **확장:** 모든 Responses 요청 입력에서 `type:"compaction"`이면서 `encrypted_content`가 `asx-compact-v1:` 또는 `cpa-ag-compact-v1:`로 시작하는 항목을 찾아, developer 메시지 `"Context summary from previous turns:\n" + summary`로 바꿉니다.
  - 위치는 `codexAgent.parseRequest` 안입니다(COMMON 경로).
  - **예외:** 대상이 Codex이고 capsule이 asx 형식이면, Codex는 이 capsule을 모르므로 passthrough 전에 `rewriteCodex`(`passthrough.ts:162`)에서도 같은 치환을 합니다. Codex 자체가 발행한 opaque `encrypted_content`는 절대 건드리지 않습니다.
- **인라인 `compaction_trigger`:** `/v1/responses` 입력에 이 항목이 있으면 Codex가 아닌 백엔드는 위 로컬 요약을 스트림 형식으로 실행합니다. 이벤트 순서는 CLIProxyAPI와 같습니다. Codex 대상이면 항목을 그대로 업스트림에 넘깁니다.
- `stream:true`인 compact 요청은 400입니다(CLIProxyAPI와 같음).

**바꿀 파일:**
- `src/gateway/server.ts`: compact 분기
- `src/proxy/compaction.ts`(새 파일): capsule 인코드·디코드, 요약 요청 합성, 결과 응답 조립
- `src/proxy/adapters/codex.ts`: parseRequest 확장
- `src/proxy/passthrough.ts`: `rewriteCodex` 확장

**수용 기준:**
- Claude, agy, Cursor 계정 모델로 `/v1/responses/compact`가 200을 반환합니다.
- 반환된 compaction 항목을 다음 요청 입력에 넣으면 요약이 developer 메시지로 들어갑니다(테스트에서 업스트림 body로 확인).
- Codex가 발행한 `encrypted_content`는 바이트 단위로 보존됩니다.

**테스트:**
- capsule 왕복
- CLIProxyAPI capsule 복호화: 테스트 벡터는 CLIProxyAPI 테스트 파일에서 찾거나 같은 알고리즘으로 생성
- 로컬 요약 요청 body의 필드 제거
- 스트림 이벤트 순서
- Codex opaque 항목 보존

---

### 2단계: 모델 이름과 라우팅

#### 2.1 괄호 thinking 접미사

**CLIProxyAPI**(`internal/thinking/suffix.go`, `apply.go`):
- **문법:** 마지막 `(`부터 끝의 `)`까지가 접미사입니다. 모델 이름은 `model[:lastOpen]`입니다.
- **값 해석:**
  - `none` → 끔
  - `auto` 또는 `-1` → 자동(예산 -1)
  - `minimal|low|medium|high|xhigh|max`(대소문자 무시) → 레벨
  - 0 이상의 정수 → 예산(`0`은 끔)
  - 그 밖 → 접미사 없음으로 취급
- **우선순위:** 접미사가 body 값보다 우선합니다(`apply.go:256-259`).
- **레벨↔예산 표**(`convert.go:12-21`): minimal 512, low 1024, medium 8192, high 24576, xhigh 32768, max 128000
- **프로바이더별 적용:**
  - OpenAI chat → `reasoning_effort`
  - Codex·xAI → `reasoning.effort`
  - Claude → `thinking.type=enabled` + `budget_tokens`, 또는 adaptive + `output_config.effort`
  - Gemini 2.5 → `thinkingBudget`, 3.x → `thinkingLevel`
  - thinking을 지원하지 않는 모델에서는 제거합니다

**asx 현재:**
- `splitModelDecoration`(`models.ts:170`)은 `…[xxx]`와 끝의 `-effort`만 받습니다.
- `KNOWN_EFFORTS`(`model-id.ts:2`)에는 extra-high, xhigh, ultra, minimal, medium, high, low, none, max가 있습니다.

**설계:**
- `model-id.ts`에 `splitParenSuffix(id): {base, thinking?: {mode:'none'|'auto'|'level'|'budget', level?, budget?}}`를 추가합니다.
  - 파싱은 `splitModelDecoration`에서 가장 먼저 합니다(`[…]`, `-high`보다 앞).
  - 가상 ID에는 공백과 괄호가 들어갈 수 있으므로, 괄호 안이 위 문법에 맞을 때만 접미사로 봅니다. 예: `demo1.codex GPT 5.6 Sol(high)`는 맞고, `… (preview)`는 맞지 않으므로 모델 이름의 일부로 둡니다.
- 파싱 결과는 COMMON 요청의 reasoning 필드로 넘깁니다. `CommonRequest`(`types.ts:57`)의 effort·thinking 필드를 확인하고, 없는 필드(예: 숫자 예산)는 추가합니다.
- **passthrough 경로:** `rewritePassthrough` 입력에 thinking 오버라이드를 넘기고, wire별 필드에 씁니다(`rewriteClaude` :84, `rewriteCodex` :162, `rewriteAgy` :199, `rewriteChat` :235, `rewriteGrokResponses` :261).
- **Claude:** 이미 claude-*-5+ 모델에 adaptive thinking을 보내는 규칙이 있습니다(커밋 `fix(claude): send adaptive thinking to claude-*-5+ models`). 레벨은 `output_config.effort`로, 숫자 예산은 adaptive를 지원하지 않는 모델에서만 `budget_tokens`로 보냅니다.
- 기존 `[effort=…]`, `-high` 형식과 동작은 그대로 둡니다. 두 형식이 함께 오면 괄호가 우선합니다.

**수용 기준:**
- `claude-sonnet-4-6(8192)`, `gpt-5.5(high)`, `gemini-3-pro(low)`, `demo1.codex GPT 5.6 Sol(xhigh)`가 해당 업스트림 필드로 들어갑니다. 테스트에서 업스트림 body로 확인합니다.
- 기존 `models.test.ts`가 전부 통과합니다.

#### 2.2 `account/model` 형식

- `parseModelRoute`(:184)의 `account--model`(:249), `account:model`(:257) 처리 옆에 `/` 구분자를 추가합니다.
- **모호성 규칙:**
  - `/` 앞부분이 **등록된 계정 이름과 정확히 일치할 때만** 계정 접두사로 봅니다.
  - 일치하지 않으면 모델 이름 전체(`models/gemini-…`, `xai/grok-imagine-image` 등)로 둡니다.
  - Gemini 경로의 `models/` 접두사는 1단계에서 먼저 벗겨 둡니다.
- CLIProxyAPI의 `force-model-prefix`(맨 이름 금지)는 만들지 않습니다. asx는 맨 이름을 route priority로 해석하기 때문입니다.

#### 2.3 모르는 모델 오류 (D1)

**CLIProxyAPI body**(`handlers_routing.go:202-218`):
```json
{"error":{"message":"unknown provider for model <name>","type":"invalid_request_error","code":"model_not_found","param":"model"}}
```

**설계:**
- `parseModelRoute`가 "해석 실패"를 명시적으로 반환하게 합니다. 지금은 :286에서 `{accountName: headerProfile, realModel}`를 반환하고, `resolveTarget`(:98)이 폴백합니다.
- `resolveTarget`은 다음 규칙을 따릅니다.

| 입력 | 동작 | 이유 |
|---|---|---|
| `model`이 비어 있음 | 기존 기본 계정 규칙 유지 | 모델 없이 오는 요청 호환 |
| `X-ASX-Profile` 헤더가 있고, 모델을 해석하지 못함 | 그 계정으로 모델 이름을 그대로 보냄. 업스트림이 404면 그대로 전달 | `asx run`으로 띄운 하네스는 항상 헤더를 붙이므로(`launch.ts:34-36`) 카탈로그에 아직 없는 새 모델을 쓸 수 있어야 함 |
| 헤더가 없고, 모델을 해석하지 못함 | `routing.unknownModelStatus`(기본 404)와 위 body | D1 |

- 오류 형식은 wire에 맞춥니다. Claude(`/v1/messages`)는 Anthropic 오류 형식(`{"type":"error","error":{"type":"not_found_error","message":…}}`)을 쓰고, 그 밖은 위 OpenAI 형식을 씁니다. Gemini는 `{"error":{"code":404,"message":…,"status":"NOT_FOUND"}}`입니다.
- 이 거부는 요청 로그에 `status:'error'`, `httpStatus`로 기록합니다.
- **회귀 위험:** 지금 폴백에 기대는 호출자가 있는지 확인하세요. 예: 모델 이름 없이 오는 Devin RPC(`dispatch.ts`), `detectSourceProvider`의 `/completions` UA 분기(:76). 해당 테스트(`server.test.ts`, `inference.test.ts`, `devin-rpc.test.ts`)가 폴백을 가정하면, 헤더를 붙이는 쪽으로 테스트를 고치는 것이 맞는지 판단해서 커밋 메시지에 적으세요.

#### 2.4 별칭과 제외 모델

**CLIProxyAPI:** `oauth-model-alias`(`name`, `alias`, `fork`, `display-name`, `force-mapping`), `oauth-excluded-models`와 계정별 `excluded-models`(대소문자 무시, `*` 와일드카드)를 씁니다.

**설계(`gateway.json`):**
- `aliases: { "<별칭>": ["<실제 모델 이름>", …] }`
  - 별칭으로 들어온 요청은 목록의 모델 중 사용 가능한 것을 route priority 순서로 고릅니다(4단계 전략이 켜져 있으면 그 전략을 씁니다).
  - `/v1/models`에 별칭을 항목으로 추가합니다(`owned_by: "asx-alias"`).
- `excludedModels: { "*": [glob…], "<계정명>": [glob…] }`
  - `/v1/models` 목록과 라우팅 후보에서 모두 뺍니다.
  - 적용 위치는 `visibleVirtualModels`(`models.ts:75`)와 `parseModelRoute`의 후보 선택입니다.
  - `model-catalog.ts`의 수동 on/off(`setModelEnabled`)와는 따로 동작합니다(둘 다 적용).
- glob은 `*`만 지원합니다(CLIProxyAPI `matchModelPattern`과 같음). 5단계 페이로드 규칙과 같은 매처를 씁니다(`src/gateway/glob.ts`).

---

### 3단계: 인바운드 API 키 (D2: 전 경로)

**CLIProxyAPI**(`config_access/provider.go:55`):
- **확인 순서:**
  1. `Authorization`(`Bearer `를 대소문자 무시로 제거, 아니면 값 그대로)
  2. `X-Goog-Api-Key`
  3. `X-Api-Key`
  4. `?key=`
  5. `?auth_token=`
- **오류:** 키가 없으면 401 `{"error":"Missing API key"}`, 틀리면 401 `{"error":"Invalid API key"}`. realtime 경로는 `{"error":{"message","type":"authentication_error","param":null,"code":"invalid_api_key"}}`입니다.

#### 3.1 게이트웨이 쪽

- `server.ts`에서 CORS와 `OPTIONS` 처리(:183-187) 바로 다음, `/healthz` 다음에 인증 미들웨어를 둡니다. `gatewayConfig.apiKeys`가 비어 있으면 건너뜁니다.
- 위 다섯 가지 방식을 모두 받고, 비교는 `crypto.timingSafeEqual`로 합니다.
- **예외 경로:**
  - `/healthz`, `/health`
  - 대시보드 정적 파일(`/`, `/dashboard`, `/dashboard/*`, `/assets/*`): SPA 껍데기에는 비밀이 없고, 데이터는 `/api/*`에서 막히기 때문입니다.
- **Devin `/exa.*`:** Devin CLI가 `credentials.toml`의 `windsurf_api_key`를 어디에 실어 보내는지(헤더 또는 protobuf 메타데이터) 먼저 확인해야 합니다. `src/gateway/devin-rpc.ts`와 `scripts/capture-devin-*.mjs`를 보세요.
  - 헤더로 오면 공통 검사를 적용합니다.
  - 메타데이터로 오면 `devin-rpc.ts`에서 꺼내 같은 검사를 합니다.
  - 확인이 안 되면 `/exa.*`는 임시로 예외로 두고, 문서와 커밋에 명시합니다.
- **대시보드 인증:** SPA는 상대 경로 fetch를 씁니다(`dashboard/src/lib/api.ts`).
  - 키 입력 화면을 두고, 입력한 키를 `localStorage`에 저장한 뒤 모든 fetch에 `Authorization: Bearer`를 붙입니다.
  - 401을 받으면 입력 화면으로 돌아갑니다.
  - `/dashboard?key=…`로 들어오면 키를 저장하고 URL에서 지웁니다. 메뉴바 WebView가 이 방식을 씁니다.
- 인증 실패는 요청 로그에 기록하지 않습니다(키를 추측하는 스캔이 통계를 오염시키므로). 대신 `ASX_DEBUG`일 때 로그만 남깁니다.

#### 3.2 호스트 쪽 클라이언트

키 공급원은 호스트의 `getAsxConfigDir()/gateway.json`(`apiKeys[0]`)입니다. 컨테이너와 같은 파일이라 따로 동기화할 필요가 없습니다.

> 갱신(원격 gateway): 키는 `{key, scope: "admin" | "manager"}` 형식도 받습니다. CLI와 메뉴바는 `ASX_GATEWAY_KEY` → `client.json`(`asx remote set`) → `gateway.json`의 첫 admin 키 순서로 고릅니다. 하네스에는 API 키 대신 `asx <harness>` 실행마다 발급하는 session token(`POST /api/sessions`)을 주입하고, 발급에 실패하면 CLI 키를 씁니다(`src/gateway/launch.ts`).

| 클라이언트 | 위치 | 변경 |
|---|---|---|
| `usage-store` | `src/usage-store.ts:48` `call()` | 키가 있으면 `Authorization` 헤더를 붙입니다. `isAsxGateway`(:28-30)의 `/healthz` 확인은 그대로 둡니다 |
| 메뉴바 | `desktop/main.swift:182`(`/api/usage?cached=1`), :533(`/dashboard`) | 설정 디렉터리의 `gateway.json`을 읽어 헤더를 붙이고, 대시보드는 `?key=`로 엽니다. 수정 후 `npm run build:desktop`으로 다시 빌드합니다 |
| 대시보드 SPA | `dashboard/src/lib/api.ts` 전체 | 3.1과 같음 |
| `daemon.ts` | `ensureGatewayRunning` :57 | `/healthz`만 쓰면 변경 없음. 확인하세요 |
| 하네스 주입 | `src/proxy/inject.ts` | 아래 표 |

**하네스 주입:** 키가 설정되어 있으면 `'asx-proxy-dummy'`와 `'asx-proxy-token'` 자리에 실제 키를 넣습니다. 키 값은 `injectProxyEndpoint`(:49) 입력으로 받습니다.

| 하네스 | 현재 | 변경 |
|---|---|---|
| Codex (:87-156) | `config.toml`의 `env_key=ASX_PROXY_API_KEY`(`'asx-proxy-dummy'`, :107), `OPENAI_API_KEY`, `auth.json` apikey 모드 | 세 곳 모두 실제 키 |
| Claude Code (:240-282) | `ANTHROPIC_API_KEY='asx-proxy-dummy'`, `ANTHROPIC_AUTH_TOKEN='asx-proxy-token'` | 둘 다 실제 키 (`AUTH_TOKEN`은 `Authorization: Bearer`로, `API_KEY`는 `x-api-key`로 나감) |
| Grok (:295-330) | `config.toml` `api_key` | 실제 키 |
| Pi (:372) | `models.json` `apiKey` | 실제 키 |
| Agy/Gemini (:448-467) | `GEMINI_API_KEY`, `GOOGLE_API_KEY` | 실제 키 (`x-goog-api-key`로 나감) |
| Cursor (:535-565) | `CURSOR_LOCAL_AGENT_API_KEY`, `ANTHROPIC_AUTH_TOKEN` | 실제 키. Cursor가 이 값을 실제 헤더로 보내는지 캡처로 확인 |
| Devin (:569-600) | `credentials.toml` `windsurf_api_key` | 실제 키 (3.1의 Devin 확인과 연동) |

**수용 기준:**
- 키를 켠 상태에서 `asx run`으로 띄운 모든 하네스가 동작합니다.
- `asx usage`, `asx usage live`, 메뉴바, 대시보드가 동작합니다.
- 키 없이 `curl`로 호출하면 401, `/healthz`는 200입니다.
- 키를 끈 상태에서는 기존과 똑같습니다.

---

### 4단계: 다중 계정 분산과 복원력

#### 4.1 쿨다운 일반화

**현재:**
- `claude-ratelimit.ts`는 `anthropic-ratelimit-unified-*` 헤더와 `retry-after`를 읽고, 메모리 Map에 계정별 쿨다운을 기록합니다(기본 60초, 퍼지 30초).
- 기록은 `server.ts` :557, :664, :726에서 하고, 읽기는 `resolveTarget`(:116-119)의 messages wire에서만 합니다.

**CLIProxyAPI**(`conductor_cooldown.go:743` `MarkResult`):
- **429:** executor가 준 `RetryAfter`를 씁니다(최소 10초). 없으면 1초부터 30분까지 지수 백오프합니다. 자격증명 단위 429는 그 계정의 모든 모델에 적용합니다.
- **404:** 12시간
- **408, 5xx, 520-526:** 일시 오류 쿨다운(`transient-error-cooldown-seconds`)
- **리셋 시각 파싱:**
  - Codex(`codex_executor_terminal.go:424`): `type=usage_limit_reached`, 그다음 `resets_at`(unix) 또는 `resets_in_seconds`
  - Gemini(`helps/json_retry_helpers.go:26`): `google.rpc.RetryInfo.retryDelay`, `ErrorInfo.metadata.quotaResetDelay`, 메시지의 `after Ns`
  - Claude: 기존 asx 구현과 같음

**설계:**
- 새 모듈 `src/gateway/cooldown.ts`를 만듭니다.
  - 키는 `(account, model | '*')`입니다.
  - API: `noteUpstreamResult(account, provider, model, status, headers, bodySnippet)`, `cooledUntil(account, model)`, `clearCooldowns()`
  - 프로바이더별 파서는 `cooldown-parsers.ts`에 모읍니다.
  - 기존 `claude-ratelimit.ts`의 파서를 그대로 옮기고, 기존 export는 새 모듈을 부르는 얇은 래퍼로 남겨 테스트를 보존합니다.
- **바디 스니펫:** Codex·Gemini의 리셋 정보는 오류 body에 있습니다. `fetchUpstreamWithRetry`가 오류 응답 body를 읽는 지점에서 최대 16KB를 넘겨 줍니다.
- 404 12시간 쿨다운은 넣지 **않습니다.** asx에서 404는 대개 모델 이름 문제이고, 계정 문제가 아니기 때문입니다.
- 설정은 `cooldown.disabled`, `cooldown.transientSeconds`입니다.
- 대시보드 `/api/accounts`에 계정별 쿨다운 만료 시각을 추가합니다(선택, 작게).

#### 4.2 계정 풀 라우팅

**적용 대상:**
- 맨 모델 이름(`gpt-5.5`, `claude-sonnet-4-6`)이나 별칭으로 들어와서 **후보 계정이 둘 이상**인 요청
- 가상 ID(`demo1.codex GPT …`), `account:model`, `account/model`, `X-ASX-Profile` 헤더로 계정을 명시한 요청은 **항상 그 계정에 고정**합니다. 쿨다운이어도 바꾸지 않습니다. 예외는 Claude 쿨다운 페일오버(:116-128)이며, 지금 동작을 유지합니다.

**전략**(`routing.strategy`, D3 기본 `priority`):

| 전략 | 동작 | CLIProxyAPI 참조 |
|---|---|---|
| `priority` | 지금처럼 route priority 순위 1위. 쿨다운 중이면 다음 순위 | — |
| `fill-first` | priority 순서대로, 쿨다운에 들어갈 때까지 한 계정만 사용 | `FillFirstSelector.Pick` :812 |
| `round-robin` | 가장 높은 priority 그룹 안에서 순환 | `RoundRobinSelector.Pick` :614 (최고 priority 버킷만, :469/:585) |
| `weighted` | smooth weighted round-robin, `routing.weights` | `WeightedRoundRobinSelector.Pick` :673 |

- `priority`와 `fill-first`의 차이: `priority`는 쿨다운이 풀리면 바로 1위로 돌아가고, `fill-first`도 같습니다. 사실상 같으므로 **`fill-first`는 `priority`의 별칭**으로 둡니다. 구현하기 전에 CLIProxyAPI 코드로 차이를 다시 확인하고, 차이가 있으면 그에 맞추세요.
- **"priority 그룹"의 정의:** `backendRank`(`route-priority.ts:200`)가 같은 계정들입니다. 같은 프로바이더의 계정 여러 개가 여기에 해당합니다.
- 선택 로직은 `src/gateway/account-selector.ts`(새 파일)로 분리합니다. `resolveTarget`이 후보 목록을 만들고 selector를 부릅니다.

#### 4.3 세션 고정

**CLIProxyAPI 키 우선순위**(`selector.go:1587-1601`, `session/info.go:50`):
1. `X-Claude-Code-Session-Id`
2. Claude `metadata.user_id`
3. `Session-Id` / `Session_id`(`Thread-Id`, `X-Codex-Turn-Metadata.session_id` 포함)
4. `X-Session-ID`
5. `X-Session-Affinity`
6. `X-Client-Request-Id`
7. body `session_id`
8. `prompt_cache_key`
9. `metadata.user_id` / `conversation_id`
10. 파생 식별자
11. 메시지 해시

`x-codex-turn-state`는 **고정 키가 아닙니다**(업스트림으로 전달만 함).

**설계:**
- `routing.sessionAffinity.enabled`(기본 false), TTL 기본 1시간, 메모리 LRU(최대 10,000개)로 둡니다.
- 위 1~9 순서로 키를 뽑습니다. 10·11(파생·해시)은 1차 범위에서 뺍니다.
- 고정된 계정이 쿨다운이면 전략으로 새 계정을 고르고 고정을 갱신합니다.
- 계정을 명시한 요청은 이 로직을 타지 않습니다.

#### 4.4 계정을 넘기는 재시도

**CLIProxyAPI:**
- `request-retry`(추가 라운드), `max-retry-credentials`(라운드당 자격증명 수, 0 이하면 전부), `max-retry-interval`(이보다 긴 쿨다운은 기다리지 않음)
- 구현은 `conductor_execution.go:121,181,234`, `conductor_selection.go:1326`에 있습니다.

**설계:**
- 계정 풀 요청(4.2 대상)에서, **클라이언트에 첫 바이트를 쓰기 전에** 408/429/5xx가 오면 다음 후보 계정으로 다시 시도합니다.
- 순서는 다음과 같습니다.
  1. 같은 계정 안의 재시도(`fetchUpstreamWithRetry`의 4회)를 먼저 합니다.
  2. 그다음 계정을 바꿉니다.
  3. 기존 "passthrough 실패 → COMMON 교차 wire 폴백"(:666-681)은 계정 재시도가 모두 실패한 뒤에 합니다.
- 설정 `retry.requestRetry`의 기본값 0에서는 현재 동작과 같습니다.
- 재시도한 각 시도는 요청 로그에 한 줄씩 기록하지 않고, 최종 결과 한 줄에 `attempts` 필드(새 컬럼, nullable)를 추가합니다. 스키마 변경은 `request-log.ts:107` 마이그레이션 방식을 따릅니다.

**수용 기준:**
- 가짜 업스트림에서 계정 A가 429(`resets_in_seconds: 120`)를 반환하면, 같은 요청이 계정 B로 성공합니다.
- 다음 요청은 120초 동안 A를 건너뜁니다.
- 명시 계정 요청은 A에서 429를 그대로 받습니다.

---

### 5단계: 스트리밍 견고성과 페이로드 규칙

#### 5.1 keepalive

**CLIProxyAPI:**
- SSE는 `": keep-alive\n\n"`(`stream_forwarder.go:75`), 웹소켓은 Ping 프레임(:154), 논스트림은 틱마다 `"\n"`(`handlers.go:593`)입니다.
- 설정 기본값은 모두 0(끔)입니다.

**설계:**
- `streaming.keepaliveSeconds > 0`이면, 마지막 쓰기 이후 N초가 지날 때마다 스트림에 `: keep-alive\n\n`을 씁니다.
  - COMMON 스트림 쓰기(`server.ts:753-809`의 `writeChunk`)와 passthrough(`pipeUpstreamResponse`, `passthrough.ts:313`) 둘 다 적용합니다.
  - passthrough는 업스트림 바이트 경계가 이벤트 경계와 다를 수 있으므로, **마지막으로 쓴 바이트가 `\n\n`으로 끝났을 때만** 주석을 끼워 넣습니다.
  - Gemini `alt` 없는 JSON 배열 스트림에는 넣지 않습니다(CLIProxyAPI와 같음).
- `streaming.nonStreamKeepaliveSeconds > 0`이면, 논스트림 요청은 헤더를 먼저 보내고(200, `application/json`) N초마다 `\n`을 쓴 뒤 마지막에 body를 씁니다.
  - 이렇게 하면 상태 코드를 먼저 확정하게 되므로, 업스트림 오류는 **body의 오류 JSON으로만** 전달됩니다. 이 제약을 설정 설명에 적으세요.
  - 첫 틱 전에 응답이 오면 평소처럼 보냅니다.

#### 5.2 bootstrap 재시도

- **CLIProxyAPI**(`handlers_stream.go:540-570`): 첫 바이트 전에 401/402/403/408/429/5xx가 오면 재시도합니다.
- **asx:** `fetchUpstreamWithRetry`가 이미 응답 상태 기준으로 재시도합니다. 빠진 것은 **200을 받았는데 첫 이벤트 전에 스트림이 끊기는 경우**입니다.
  - `streaming.bootstrapRetries > 0`이면, 이 경우 클라이언트에 아직 아무것도 쓰지 않았을 때 업스트림을 다시 호출합니다.
  - COMMON 경로는 `forEachUpstreamEvent`(`src/proxy/server.ts:347`)의 첫 이벤트 이전 단계에서, passthrough는 첫 청크 이전 단계에서 처리합니다.
  - keepalive 주석은 "쓰기"로 치지 않도록 첫 이벤트 전에는 보내지 않습니다.

#### 5.3 페이로드 규칙

**CLIProxyAPI**(`config_types.go:393-435`, `payload_helpers.go:37`):
- 규칙 종류: `default`, `default-raw`, `override`, `override-raw`, `filter`
- 각 규칙은 `{models:[{name(glob), protocol, from-protocol, headers, match, not-match, exist, not-exist}], params:{경로: 값}}`입니다. filter의 `params`는 경로 배열입니다.
- 적용 순서:
  1. default: 먼저 쓴 값이 이깁니다. 원래 요청에 경로가 있으면 건너뜁니다
  2. default-raw
  3. override: 나중에 쓴 값이 이깁니다
  4. override-raw
  5. filter: 삭제
- thinking 적용 **이후**에 실행합니다.

**설계(`gateway.json` `payload`):**
```jsonc
{
  "default":  [{ "models": [{ "name": "gpt-5*", "protocol": "responses" }], "params": { "reasoning.summary": "auto" } }],
  "override": [{ "models": [{ "name": "claude-*" }], "params": { "max_tokens": 32000 } }],
  "filter":   [{ "models": [{ "name": "*", "protocol": "chat" }], "params": ["stream_options"] }]
}
```
- `protocol`은 **업스트림 wire**(`WireFamily`, `wire-family.ts:11`)입니다. `fromProtocol`은 클라이언트 wire입니다.
- 경로는 점 표기(`a.b.0.c`)입니다. `-raw` 변형은 값이 JSON 문자열입니다. 1차에서는 `default`, `override`, `filter`만 구현하고, `-raw`와 `headers`/`match`/`exist` 조건은 스키마에 자리만 만들어 둡니다(검증은 통과, 미구현이면 경고 로그).
- **적용 지점:** 업스트림 body를 만든 직후, 전송 직전입니다.
  - passthrough는 `rewritePassthrough` 결과 body에, COMMON은 `backend.buildRequest` 결과에 적용합니다.
  - 공통 함수는 `src/proxy/payload-rules.ts`(새 파일) `applyPayloadRules(body, {model, upstreamWire, clientWire})`입니다.
  - Cursor h2 같은 protobuf 백엔드(`backend.executeRequest`)는 JSON body가 아니므로 적용하지 않고 문서에 적습니다.
- 모델 이름 glob은 **업스트림에 보내는 실제 모델 이름**에 맞춥니다.

**수용 기준:** 가짜 업스트림 테스트에서 세 규칙이 passthrough와 COMMON 양쪽 body에 반영됩니다. 규칙이 없으면 body가 바이트 단위로 같습니다.

---

### 6단계: Responses 웹소켓

**목표:** Codex CLI가 웹소켓 전송을 켜도 asx에서 동작하게 합니다. 7단계 realtime의 기반이기도 합니다.

**CLIProxyAPI**(`openai_responses_websocket.go` 외):
- **메시지 타입:** `response.create`, `response.append`
  - 첫 `create`에는 `model`과 `input` 배열이 있어야 하고, `stream=true`를 강제합니다.
  - 이후의 `create`나 `append`는 이전 요청·출력과 병합합니다(`_requests.go:30-50`). 업스트림이 Codex·xAI 웹소켓이면 `previous_response_id`로 증분 요청을 보냅니다(:108).
  - 그 밖의 타입은 400 `unsupported websocket request type`입니다.
- `generate:false`는 로컬에서 만드는 가짜 prewarm 응답입니다(`_prewarm.go:17,86`).
- **연결 방식:** 메시지마다 HTTP 파이프라인으로 실행합니다(:204, 루프 :405). Codex·xAI 자격증명에 websockets 속성이 있으면 업스트림 WS로 직결합니다(:374-382, :486).
- **close code:** 1012(`upstream requires HTTP replay`), 1009(메시지 너무 큼)
- **오류 이벤트**(`_forward.go:580`): `{"type":"error","status":N,"error":{…},"headers":{…}}`
- 이전 응답이 없으면 409 `previous_response_not_found`(:900)입니다.
- `x-codex-turn-state`는 업그레이드 응답에 되돌려 주고(:886), 업스트림으로 전달합니다.
- `compaction_trigger` 항목은 병합할 때 버리고(:357), Codex CLI 로컬 compaction 요약 접두사(`codexLocalCompactionSummaryPrefix` :43, "Another language model started to solve this problem…")를 감지합니다(`_requests.go:249`).

**설계:**
- **의존성:** `ws`와 `@types/ws`를 추가합니다. Node 24의 전역 `WebSocket`은 클라이언트뿐이라 서버에는 `ws`가 필요합니다.
  - 게이트웨이 번들(`vite.config.ts` gateway 모드, `scripts/bundle-gateway.mjs`)에서 `ws`의 선택적 네이티브 의존성(`bufferutil`, `utf-8-validate`)은 external로 두거나 무시되게 설정합니다.
  - 컨테이너에서 로드되는지 반드시 확인하세요(`dist`만 마운트되고 `node_modules`는 없을 수 있음. `docker/Dockerfile` 확인).
- **업그레이드:** `server.on('upgrade')`에서 `/v1/responses`와 `/backend-api/codex/responses`만 받고, 나머지는 `socket.destroy()`합니다. 3단계 인증을 업그레이드 요청에도 적용합니다.
- **1차: HTTP 재생**
  1. 연결마다 `ResponsesWsSession {lastRequest, lastOutputItems, pinnedAccount}`을 둡니다.
  2. `response.create`나 `response.append`를 받으면 CLIProxyAPI 규칙대로 전체 요청으로 병합합니다(이전 `input` + 이전 출력 항목 + 새 `input`). `previous_response_id`는 제거합니다.
  3. 기존 `/v1/responses` 파이프라인(passthrough와 COMMON 모두)을 **내부 함수 호출**로 실행합니다. 이를 위해 `server.ts`의 추론 처리부를 `req`/`res` 없이 부를 수 있는 함수로 먼저 분리하는 리팩터링이 필요합니다(`dispatch.ts` `runCommonInference`가 선례).
  4. SSE 이벤트를 하나씩 WS 텍스트 메시지(이벤트 JSON 그대로)로 보냅니다.
  5. 오류는 위 오류 이벤트 형식으로 보냅니다.
- **계정 고정:** 첫 요청에서 정한 계정을 세션 동안 유지합니다(4단계 세션 고정과 같은 개념).
- `generate:false`면 업스트림을 호출하지 않고 가짜 완료 이벤트를 만듭니다.
- **keepalive:** 설정이 켜져 있으면 Ping 프레임을 보냅니다.
- `x-codex-turn-state`는 업그레이드 응답 헤더로 되돌려 주고, 내부 요청 헤더로 넘깁니다.
- 메시지 크기 제한(`maxPayload`)을 넘으면 1009로 닫습니다.
- **2차: Codex 업스트림 WS 직결(선택)**
  - Codex 계정 대상이고 증분 요청이면 `wss://chatgpt.com/backend-api/codex/responses`에 업스트림 WS를 열어 양방향으로 중계합니다.
  - 헤더(`responses_websockets=2026-02-06` 등)는 `docs/COMPETITOR-ANALYSIS.md:121-123`과 CLIProxyAPI `codex_websockets_request.go:87`를 확인합니다.
  - 직결이 불가능한 상황(계정 변경, 이전 소켓 유실)이면 1012로 닫아 클라이언트가 HTTP로 다시 시도하게 합니다.
- **하네스:** Codex 하네스 주입(`inject.ts:87`)은 기본적으로 WS를 켜지 **않습니다.** 설정 플래그가 있을 때만 켭니다. Codex CLI의 설정 키는 Codex 소스나 문서에서 확인하세요.

**수용 기준:**
- 실제 Codex CLI에서 웹소켓 전송을 켜고 다중 턴 대화, 툴 호출, compact가 됩니다.
- 호환성 체크 `ws` 태그가 통과합니다.
- 웹소켓을 쓰지 않는 기존 경로에는 영향이 없습니다.

**테스트:** `ws` 클라이언트로 게이트웨이 테스트 서버에 연결해서 다음을 확인합니다.
- create 왕복
- append 병합(업스트림 body 확인)
- 잘못된 타입이면 400 오류 이벤트
- 인증 실패면 업그레이드 거부
- 큰 메시지면 1009

---

### 7단계: 미디어와 부가 API

**공통 원칙:**
- 대응하는 백엔드로만 보냅니다. 이미지·비디오를 Claude로 교차 변환하는 식의 처리는 하지 않습니다.
- 대응 계정이 없으면 400 `{"error":{"message":"<경로> requires a <provider> account","type":"invalid_request_error","code":"unsupported_backend"}}`를 반환합니다.
- 모든 경로는 요청 로그에 기록합니다. 이미지·비디오는 토큰 대신 `usage` 필드가 있으면 그대로 기록합니다.
- 경로 하나마다 커밋합니다. 순서는 이미지 → 비디오 → interactions → realtime·live입니다.
- 끝나면 `docs/PROXY_PROTOCOL.md` 원칙 5(:43)와 비범위 목록(:315-325)을 고칩니다.

#### 7.1 이미지 `POST /v1/images/generations`, `/v1/images/edits`

**CLIProxyAPI**(`openai_images_handlers.go`):
- 기본 모델은 `gpt-image-2`이고, 지원하지 않는 모델은 400(:261)입니다.
- **`gpt-image-1.5`, `gpt-image-2`, `gpt-image-2.5[-flare|-sunburst]`:** Codex executor의 `executeOpenAIImage`(`codex_openai_images.go:87`)로 갑니다. 두 가지 방식 중 하나로 실행합니다.
  - `/images/generations|edits`를 직접 호출(:481)
  - `/responses`에 메인 모델 `gpt-5.4-mini`와 `image_generation` 툴을 넣어 호출

  어느 방식을 언제 쓰는지는 `:481` 주변 분기를 읽고 그대로 따르세요.
- **`grok-imagine-image`, `-quality`, `-2.0`**(`xai/`, `x-ai/`, `grok/` 접두사 허용, :226): `handleXAIImages`(:1157)가 xAI `/images/generations|edits`(`xai_executor.go:39`)로 보냅니다. `aspect_ratio`와 `resolution` 기본값은 1:1, 1k입니다.
- **응답:** OpenAI `{created, data:[{b64_json|url, revised_prompt}], usage}`, `response_format` 기본값은 `b64_json`입니다. 스트림은 SSE입니다(:1497, :1788).
- 이미지 전용 모델을 다른 경로(chat 등)로 요청하면 503입니다(`handlers_routing.go:226-247`). asx도 같은 오류를 냅니다.

**설계:**
- `src/proxy/media/images.ts`(새 파일)를 만듭니다.
  - Codex 쪽은 `codexAuthFromCred`(`codex.ts:22`)로 인증을 만들어 위 두 방식 중 하나로 호출합니다. Responses 방식이면 SSE에서 `image_generation_call` 결과를 뽑아 OpenAI images 응답으로 조립합니다.
  - Grok 쪽은 `api.x.ai` 자격증명(`grok.ts:127`)을 씁니다. 구독 cli-chat-proxy 자격증명으로 이미지 API를 쓸 수 있는지 확인하고, 안 되면 `unsupported_backend`를 반환합니다.
- `edits`는 `multipart/form-data`와 JSON 둘 다 받습니다(CLIProxyAPI 핸들러 확인).
- 이미지 모델을 `/v1/models`에 노출할지는 CLIProxyAPI 목록 동작을 확인해 맞춥니다.

#### 7.2 비디오

**경로:** `POST /v1/videos`, `/v1/videos/generations`, `/v1/videos/edits`, `/v1/videos/extensions`, `GET /v1/videos/:request_id`, `/openai/v1/videos`, `GET /openai/v1/videos/:video_id`, `GET /openai/v1/videos/:video_id/content`

**CLIProxyAPI**(`openai_videos_handlers.go`):
- 모델은 `grok-imagine-video`, `-1.5`, `-1.5-preview`이고, `sora-2*`는 `grok-imagine-video`로 매핑합니다(:197-227).
- **OpenAI 형식 생성**(:692): `{object:"video", id:<xAI request_id>, status:"queued", progress, model, seconds, size}`(:529)
- **조회**(:773): xAI `GET /videos/{id}`(`xai_executor_media.go:92-97`), 상태는 `openAIVideoStatus`(:677)로 매핑합니다.
- **콘텐츠**(:823): `video.url`을 스트림으로 내려줍니다.
- 네이티브 xAI 경로는 `/videos/{generations,edits,extensions}`(:728)입니다.
- 서버 쪽 폴링은 없고, 클라이언트가 폴링합니다.
- 작업 ID와 계정의 매핑은 TTL 3시간 캐시로 둡니다(:45, :69).

**설계:**
- `src/proxy/media/videos.ts`(새 파일)를 만듭니다.
- 작업 ID와 계정 매핑은 메모리 Map(TTL 3시간)으로 둡니다. 게이트웨이를 재시작하면 매핑이 사라지므로, 조회할 때 매핑이 없으면 xAI 계정을 차례로 시도합니다. 그래도 없으면 404입니다.
- 콘텐츠는 `providerFetch`로 받아 그대로 흘려보냅니다. 메모리에 버퍼링하지 않습니다.

#### 7.3 `POST /v1beta/interactions`

**CLIProxyAPI**(`interactions_handlers.go:93`):
- `model`과 `agent` 중 정확히 하나만 있어야 하고, `stream`은 boolean이어야 합니다. `models/` 접두사는 벗깁니다.
- agent 요청은 프로바이더 `gemini-interactions`로 고정하고, 선택용 모델로 `gemini-2.5-flash`를 씁니다.
- 업스트림은 `{base}/v1beta/interactions`(`gemini_executor.go:403,485`)입니다.
- 스트림 청크가 `event:`나 `data:`로 시작하면 그대로 보내고, 아니면 `data:`로 감쌉니다.

**설계:**
- **1차:** Gemini **API 키** 자격증명이 있는 계정만 지원하고, `generativelanguage.googleapis.com/v1beta/interactions`로 그대로 전달합니다.
- asx의 agy 계정은 OAuth(Code Assist, `v1internal`)라 Interactions API가 없을 가능성이 큽니다. 이 경우 `unsupported_backend`를 반환합니다.
- **2차(선택):** `model` 요청을 `generateContent`로 변환합니다. 이 변환은 agy 어댑터의 agent 쪽 파서를 거쳐 COMMON을 타게 하고, 쌍별 converter는 만들지 않습니다(3절 원칙 1).
- API 키 계정 개념이 asx에 없다면, 먼저 `src/providers`에 Gemini API 키 계정 유형이 필요한지 확인하세요. 필요하면 이 항목은 **별도 작업으로 분리**하고, 이 문서 11절에 기록합니다.

#### 7.4 realtime과 live

**경로**(`server_routes.go:85-100`):
- `GET /v1/realtime`(WS)
- `POST /v1/realtime`, `/v1/realtime/calls`, `GET /v1/realtime/calls/:call_id`
- `POST /v1/realtime/client_secrets`, `/sessions`, `/transcription_sessions`
- `/v1/realtime/translations*`
- `POST /calls/:call_id/{hangup,accept,reject,refer}`
- `POST /v1/live`, `GET /v1/live/:call_id`

**CLIProxyAPI**(`internal/client/codex/live/`):
- **SDP call**(`live.go:183`): `https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas`(:31), 기본 모델 `gpt-live-1-codex`. `gpt-realtime*`는 이 모델로 매핑합니다(`client_secret.go:368`).
- **WS**(`websocket.go:24`): `call_id`가 있으면 sideband로 가고, 없으면 `wss://api.openai.com/v1/realtime?model=`(`sideband.go:30`, `websocket.go:252`)에 연결합니다.
- **sideband URL:** `/realtime/calls/{id}` 또는 `/realtime?intent=quicksilver&call_id=`(`sideband.go:533`)
- **client secret**(`client_secret.go:21-24, 208, 233`): 접두사 `ek_`, 수명은 기본 10분(10초~2시간). 세션 응답은 `{id:"sess_…", object:"realtime.session", expires_at}`입니다.
- realtime 인증은 `ek_` client secret을 먼저 시도하고, 아니면 일반 키를 씁니다.
- hangup은 전달하고(`capabilities.go:141`), translation·transcription·SIP는 501 `realtime_capability_not_supported`입니다.

**설계:**
- `src/proxy/media/realtime.ts`(새 파일)를 만듭니다. 6단계의 `upgrade` 처리와 `ws`를 재사용합니다.
- 오디오와 SDP는 변환하지 않고 **바이트 그대로 양방향 중계**합니다.
- **client secret:** asx가 `ek_` 형식 토큰을 발급하고, 메모리에 `{account, model, expiresAt}`를 둡니다. realtime 경로 인증에서 `ek_` 토큰을 먼저 확인합니다(3단계 미들웨어 확장). 업스트림 자격증명은 절대 클라이언트에 주지 않습니다.
- 지원하지 않는 기능(translation, transcription, SIP accept·reject·refer)은 CLIProxyAPI와 같은 501을 반환합니다.
- Codex 계정의 ChatGPT 토큰이 `api.openai.com` realtime에 통하는지는 실제 계정으로 확인해야 합니다. 안 되면 sideband(chatgpt.com) 경로만 지원하고 문서에 적습니다.

**7단계 수용 기준:**
- 실제 계정으로 경로마다 한 번씩 호출해 성공합니다.
  - 이미지: 파일 생성
  - 비디오: 생성 → 조회 → 콘텐츠 다운로드
  - interactions: 응답 수신(또는 계정이 없으면 명확한 오류)
  - realtime: 세션 수립과 텍스트 이벤트 왕복
- 호환성 체크 `media` 태그의 결과를 기록합니다.

## 6. 검증 계획

| 층 | 방법 | 시점 |
|---|---|---|
| 단위 | 경로 판별(`selectModelsFormat`, 정규화), 접미사 파서, glob, 쿨다운 파서, selector, 페이로드 규칙, capsule, WS 병합 | 각 항목 커밋 |
| 게이트웨이 통합 | `startGatewayServer({port:0})`와 가짜 업스트림으로 업스트림 body와 클라이언트 응답을 둘 다 검사 | 각 항목 커밋 |
| 호환성 체크 | `node scripts/compat-check.mjs` 결과를 기준선(`docs/compat-baseline.json`)과 비교 | 각 단계 끝 |
| 실제 하네스 | Claude Code, Codex CLI(HTTP, 6단계 뒤에는 WS), Gemini CLI, OpenCode로 툴 호출이 포함된 대화 | 각 단계 끝 |
| 회귀 | `npm test`, `npx tsc --noEmit`, `npm run build`, `asx restart` 후 `asx usage`, 대시보드 | 매 커밋 전 |
| 호환성 확인 | 3단계 뒤: 키를 켠 상태로 위 전부. 끈 상태로 한 번 더 | 3단계 끝 |

## 7. 위험과 대응

| 위험 | 영향 | 대응 |
|---|---|---|
| D1(모르는 모델 오류)로 기존 호출이 깨짐 | 폴백에 기대던 하네스나 스크립트가 실패 | 헤더가 있는 요청은 폴백 대신 통과시키고(2.3 표), 테스트로 `asx run` 하네스 전부를 확인 |
| 괄호 접미사가 가상 ID의 괄호와 충돌 | 모델 이름이 잘림 | 문법에 맞을 때만 접미사로 봄. 가상 ID 표시 이름에 괄호가 있는지 `presentedModelLabel`(:55) 확인 |
| 인증 도입 후 호스트 클라이언트 누락 | 메뉴바나 CLI가 401 | 3.2 표를 체크리스트로 쓰고, 키를 켠 상태로 전부 확인 |
| Docker 바인드 마운트에서 설정 변경 감지 실패 | 설정이 반영되지 않음 | mtime 폴링(0.1) |
| `ws` 번들이나 컨테이너 로드 실패 | 게이트웨이 시작 실패 | 번들 설정 확인. 시작 시 `ws`를 동적 import하고, 실패하면 WS만 끄고 로그 |
| 계정 분산으로 프롬프트 캐시 적중률 하락 | 비용·지연 증가 | 기본 전략은 `priority`(D3), 세션 고정 제공 |
| 논스트림 keepalive가 상태 코드를 먼저 확정 | 클라이언트가 오류를 200으로 받음 | 기본 끔. 설정 설명에 명시 |
| 로컬 compact 요약 품질 | 긴 세션에서 맥락 손실 | CLIProxyAPI와 같은 프롬프트. 요약 모델은 요청 모델과 같은 계정 사용 |
| 미디어 업스트림이 구독 자격증명을 거부 | 해당 경로 사용 불가 | `unsupported_backend`로 명확히 실패하고, 문서에 계정 요구 사항을 기록 |
| 추론 처리부 리팩터링(6단계) 회귀 | 전 경로 영향 | 리팩터링만 담은 커밋을 먼저 만들고 전체 테스트와 하네스 확인 후 WS 추가 |

## 8. 범위 밖

- 관리 API(`/v0/management/*`), `config.yaml`, `~/.cli-proxy-api` 인증 파일, CLIProxyAPI 바이너리 수명주기, Quotio 연동
- AI Studio `/v1/ws` 릴레이(CLIProxyAPI 전용이라 에이전트가 쓰지 않음)
- CLIProxyAPI의 Home 모드, UA·fingerprint 위장 프로필, 플러그인
- 세션 고정의 파생 식별자·메시지 해시 키(4.3)
- 페이로드 규칙의 `-raw` 변형과 `headers`/`match`/`exist` 조건(5.3, 자리만 마련)

## 9. 진행 순서와 규모

| 순서 | 단계 | 규모 | 비고 |
|---|---|---|---|
| 1 | 0 (설정, 호환성 체크) + 1 (경로 표면) | 작음 | 체크 스크립트로 기준선 확보가 먼저 |
| 2 | 2 (모델 이름, 모르는 모델 오류) | 작음~중간 | 가상 ID 회귀 테스트 필수 |
| 3 | 3 (전 경로 인증) | 중간 | 대시보드, CLI, 메뉴바, 하네스 주입 |
| 4 | 5 (스트리밍, 페이로드) | 중간 | |
| 5 | 4 (분산, 쿨다운, 세션 고정, 재시도) | 중간~큼 | |
| 6 | 6 (Responses WS) | 큼 | 추론 처리부 리팩터링 선행. 7.4의 기반 |
| 7 | 7 (이미지 → 비디오 → interactions → realtime·live) | 큼 | 경로 하나당 커밋 하나 |

단계 번호와 진행 순서가 다른 것은 의도한 것입니다. 5단계(스트리밍·페이로드)가 4단계(분산)보다 작고 독립적이어서 먼저 합니다.

## 10. 진행 기록

### 10.1 커밋

| 커밋 | 내용 |
|---|---|
| `dca4471` | 0~2·4~6단계 게이트웨이 핵심 (설정, 경로, 모델 이름, 인증 미들웨어, 쿨다운·분산, keepalive, 페이로드, Responses WS) |
| `39f4dab` | 3.2 호스트 클라이언트와 하네스 키 주입 |
| `fed3a57` | 7단계 미디어·realtime |
| `23926ee` | 호환성 체크로 찾은 수정 + `scripts/compat-check.mjs` |
| `74912f8` | 실제 하네스 검증으로 찾은 수정 + `scripts/verify-superset-harnesses.mjs` |

### 10.2 계획과 다르게 결정한 것

- **웹소켓 구현:** 계획대로 `ws` 패키지를 씁니다. 게이트웨이 번들에서 선택적 네이티브 의존성(`bufferutil`)은 "설치 안 됨" 스텁이 되고, `ws`가 순수 JS로 동작합니다. 업스트림 쪽 웹소켓(realtime 중계)은 `undici`의 `WebSocket`(헤더 지정 가능)을 씁니다.
- **6.0 추론 처리부 리팩터링:** 하지 않았습니다. WS와 로컬 compact는 게이트웨이 자신의 `POST /v1/responses`를 loopback으로 호출합니다(`INTERNAL_HEADER` 토큰으로 인증 우회, `x-asx-fail-fast`로 같은 계정 재시도 생략). 모든 백엔드·passthrough·COMMON 경로를 그대로 재사용하고 회귀 위험이 없습니다.
- **계정 풀 재시도 의미:** 계획의 "`requestRetry` 기본 0이면 계정 하나만"은 CLIProxyAPI와 달랐습니다. CLIProxyAPI는 한 라운드에서 모든 자격증명을 시도하고 `request-retry`는 추가 라운드입니다. 이제 맨 모델 이름·별칭 요청은 기본으로 후보 계정 전체를 시도하고(`maxRetryAccounts`로 제한), 마지막 후보가 아니면 같은 계정 재시도 없이 바로 다음 계정으로 넘어갑니다. 실제로 7일 한도를 다 쓴 `demo1.claude`가 2분간 멈추던 문제가 이것으로 해결됐습니다.
- **Codex compact:** ChatGPT의 `/responses/compact`는 이제 404입니다(Codex 0.155는 `remote_compaction_v2`로 `/responses` 안의 `compaction_trigger`를 씁니다). 게이트웨이는 404를 받으면 같은 계정으로 인라인 `compaction_trigger` 턴을 실행해 Codex가 발행한 compaction 항목을 그대로 돌려줍니다.
- **Codex가 아닌 compact:** 계획대로 모든 백엔드에서 로컬 요약합니다(CLIProxyAPI는 Antigravity만 로컬, Claude·Gemini는 501). asx capsule은 `asx-compact-v1:` + base64url JSON이고, CLIProxyAPI의 `cpa-ag-compact-v1:`(AES-GCM) capsule도 읽습니다.
- **모르는 모델:** 기본 404, `routing.unknownModelStatus: 400`으로 CLIProxyAPI와 같은 상태 코드를 쓸 수 있습니다. `X-ASX-Profile`(또는 `/asx-profile/<name>` 경로) 고정 요청은 모르는 모델도 그 계정으로 통과시킵니다. `excludedModels`에 걸린 모델은 고정 여부와 관계없이 거부합니다.
- **realtime:** 모델 웹소켓은 `wss://api.openai.com/v1/realtime`에 Codex ChatGPT 토큰으로 붙습니다(GA API라 `OpenAI-Beta` 헤더를 보내지 않고, 클라이언트 모델을 그대로 씁니다). SDP call·sideband는 `chatgpt.com/backend-api/codex/realtime*`로 보내고, 이쪽만 `gpt-realtime*` → `gpt-live-1-codex` 매핑을 합니다.
- **bootstrap 재시도:** COMMON 경로에만 적용했습니다. passthrough는 업스트림 헤더를 그대로 먼저 보내므로 첫 바이트 전 재시도 지점이 없습니다(같은 계정 재시도는 `fetchUpstreamWithRetry`가 이미 합니다).
- **논스트림 keepalive:** COMMON 논스트림에만 적용했습니다(passthrough 논스트림은 업스트림 헤더 대기 중이라 적용 지점이 없음).
- **재시도 기록:** `attempts` 컬럼은 추가하지 않았습니다. 넘어간 시도는 기록하지 않고 최종 결과 한 줄만 남습니다.
- **추가로 생긴 것:** `/asx-model/<id>/`, `/asx-profile/<name>/` 기준 URL 접두사. agy 1.2.x가 `settings.json`의 `customModels`를 무시해서(런타임 플래그 `AllowCustomModels`) 게이트웨이 모델을 고를 수 없기 때문에, 런처가 `--model`을 빼서 `GOOGLE_GEMINI_BASE_URL`에 넣습니다.

### 10.3 "확인 필요" 항목의 결과

| 항목 | 결과 |
|---|---|
| D1 상태 코드 | 기본 404 유지, 400 선택 가능. 기본값을 400으로 바꿀지는 아직 사용자 확인 전 |
| Devin 키 전달 방식 | 헤더가 아니라 요청 proto의 metadata(field 1 → field 3, JSON이면 `metadata.apiKey`). `/exa.*`는 본문을 읽은 뒤 이 키로 인증 |
| Gemini `alt` 형식 | agy는 `alt=sse`로 스트리밍. `alt`(`$alt`)가 `sse`가 아니면 Google API·CLIProxyAPI처럼 JSON 배열 스트림(`[{…},\r\n{…}]`, `application/json`)으로 응답. 업스트림은 항상 SSE로 받아 `createSseToJsonArray`로 다시 묶음(passthrough·COMMON 모두) |
| Codex WS 설정 키 | Codex 0.155는 기능 플래그(`responses_websockets*`)가 "removed"이고 제공자별 `supports_websockets = true`로 켬. 하네스 기본 주입은 끈 상태 유지 |
| Grok 구독 자격증명의 미디어 | OIDC(cli-chat-proxy)로 xAI 비디오 작업 생성·조회가 됨(실측). 이미지도 같은 경로 |
| Gemini API 키 계정 | 이 머신의 agy 계정은 모두 OAuth라 `/v1beta/interactions`는 `unsupported_backend`. API 키 계정 유형은 별도 작업 |
| realtime 업스트림 인증 | Codex ChatGPT 토큰으로 `api.openai.com/v1/realtime`가 인증됨(텍스트 왕복 "Pong." 실측) |
| CLIProxyAPI 기준선 | Go와 CLIProxyAPI 인증 파일이 없어 직접 실행한 기준선은 만들지 못함. 체크 스크립트의 기대값은 CLIProxyAPI 코드(2.3절 참조)에서 가져옴 |

### 10.4 검증 결과

2026-09-25, 게이트웨이 `http://127.0.0.1:8080`(vault 컨테이너, 최신 빌드).

**호환성 체크** (`node scripts/compat-check.mjs --with-media`): **29/29 통과**. 모델 목록 5가지 형식, Gemini 단일 조회(존재·404), chat·completions·messages·responses 스트림과 논스트림, `count_tokens`, Codex·Claude compact, `/backend-api/codex/*`, Gemini `generateContent`·SSE·JSON 배열 스트림·`countTokens`, `(low)`·`(2048)` 접미사, 모르는 모델 404, Responses 웹소켓 2턴 맥락 유지, 이미지 생성, realtime client secret.

**실제 하네스** (`npx vite-node scripts/verify-superset-harnesses.mjs [--auth]`): 각 하네스 바이너리를 `asx <harness>`와 같은 방식으로 띄워 "`proof.txt`에 논스를 써라"는 파일 쓰기 과제를 주고, 파일 내용으로 판정합니다.

| 시나리오 | 인증 끔 | 인증 켬 (`apiKeys`) |
|---|---|---|
| claude × claude (sample.claude Sonnet 5) | PASS | PASS |
| codex × codex (demo2.codex GPT 5.5) | PASS | PASS |
| grok × grok (demo-grok Grok 4.7 Fast) | PASS | PASS |
| agy × agy (demo-agy Gemini 3.6 Flash) | PASS | PASS |
| cursor × cursor (demo-cursor Composer 2.5) | PASS | PASS |
| devin × devin (demo-devin SWE 1.6 Fast) | PASS | PASS |
| claude × codex | PASS | PASS |
| codex × claude | PASS | PASS |
| grok × zai (demo-zai GLM5.3) | PASS | PASS |
| agy × codex | PASS | PASS |
| cursor × claude | PASS | PASS |
| devin × codex | PASS | PASS |
| claude `(low)` 접미사 | PASS | PASS |
| codex `(high)` 접미사 | PASS | PASS |
| codex Responses 웹소켓 (`supports_websockets=true`, WS 턴 +2 확인) | PASS | PASS |
| 합계 | **15/15** | **15/15** (+ `asx usage` 저장소 호출, 인증 없는 요청 401) |

pi 하네스는 이 머신에 설치되어 있지 않아 제외했습니다.

**추가 실측:**

| 항목 | 결과 |
|---|---|
| xAI 비디오 생성 → 조회 (OIDC 계정) | 성공 (`queued` → progress) |
| realtime 웹소켓 (`gpt-realtime`, Codex 토큰) | 텍스트 왕복 성공 ("Pong.") |
| 한도 소진 계정 페일오버 | 다음 계정으로 즉시 넘어감 |
| `/v1beta/interactions` | OAuth agy 계정뿐이라 `unsupported_backend` (예상대로) |

**단위·통합 테스트:** 847개 중 844개 통과, 2개 skip. 실패 1개는 `vault-login.test.ts`로, 작업 전부터 실패하던 선택 테스트입니다(실행 중인 컨테이너에 `personal.claude` 계정이 있어야 통과). `inference.test.ts`의 Devin 테스트가 다른 파일과 함께 돌 때 가끔 15초 타임아웃에 걸리지만, 재실행하면 통과합니다.

**실측 중 찾아 고친 것:** 한도 소진 계정에서 2분 멈춤, Codex compact 404, 미디어 페일오버, xAI `seconds`/`duration` 중복, realtime 베타 헤더와 모델, agy 모델 선택(런처 base URL), agy passthrough 모델 id 404, Code Assist CRLF 프레이밍, Codex `function_call_output` id 거부, Devin 인증 키 위치. 앞의 두 가지와 Devin 인증은 이번 설계의 결함이었고, 나머지는 원래 있던 문제가 실측에서 드러난 것입니다.

## 11. 체크리스트

- [x] 0.1 `gateway.json` 로더
- [x] 0.2 `scripts/compat-check.mjs` (CLIProxyAPI 실행 기준선은 10.3 참고)
- [x] 1.1 Codex 별칭, alpha search, compact 재시도
- [x] 1.2 Gemini `:countTokens`, `GET /v1beta/models/{m}`
- [x] 1.3 `/v1/models` 형식 판별
- [x] 1.4 `streamGenerateContent`의 `alt` (10.3)
- [x] 1.5 Codex가 아닌 백엔드의 compact, `compaction_trigger`
- [x] 2.1 괄호 thinking 접미사
- [x] 2.2 `account/model`
- [x] 2.3 모르는 모델 오류 (기본 404, 400 선택)
- [x] 2.4 별칭, 제외 모델
- [x] 3.1 게이트웨이 인증 미들웨어, 대시보드 키 입력
- [x] 3.2 호스트 클라이언트와 하네스 주입
- [x] 4.1 공통 쿨다운
- [x] 4.2 계정 풀 전략
- [x] 4.3 세션 고정
- [x] 4.4 계정을 넘기는 재시도
- [x] 5.1 keepalive
- [x] 5.2 bootstrap 재시도 (COMMON)
- [x] 5.3 페이로드 규칙 (`default`/`override`/`filter`)
- [x] 6.0 추론 처리부 리팩터링 → loopback으로 대체 (10.2)
- [x] 6.1 Responses WS (HTTP 재생)
- [ ] 6.2 Codex 업스트림 WS 직결 (선택, 미구현)
- [x] 7.1 이미지
- [x] 7.2 비디오
- [x] 7.3 interactions (API 키 계정 전용)
- [x] 7.4 realtime, live
- [x] `docs/PROXY_PROTOCOL.md` 범위 갱신

## 12. 교차 하네스 장기 세션 점검 (2026-09-25)

claude·codex·grok 하네스 × claude·codex·grok 백엔드(일부 cursor 포함)를 실제 하네스 바이너리로 돌렸습니다. 러너는 `scripts/verify-long-sessions.mjs`와 `scripts/verify-native-features.mjs`입니다.

| 묶음 | 시나리오 | 결과 |
|---|---|---|
| 서브에이전트, `/goal`, 3턴 resume | 3 × 3 × 3 = 27 | 전부 통과 |
| 편집 도구, 이미지 입력, 웹 페치, 웹 검색, `/compact` | 3 × 3 × 5 = 45 | 전부 통과 |
| 10턴 연속 세션, 세션 중 게이트웨이 재시작 | 3 × 3 × 2 = 18 | 전부 통과 |
| cursor 하네스·백엔드 (서브에이전트, goal, resume) | 12 | 전부 통과 |

실패로 기록된 실행 중 일부는 맥북이 배터리 상태에서 덮개가 닫혀 잠든 동안 생긴 것(`pmset` 로그로 확인)이었고, 깨어난 뒤 재실행해 통과했습니다.

### 찾아서 고친 장기 세션 문제

| 문제 | 영향 | 수정 |
|---|---|---|
| undici HTTP/2가 큰 요청 본문(약 128KB)에서 멈춤 | 대화가 길어지거나 `/compact`하면 응답이 10분간 없음 | 업스트림 HTTP/1.1 keep-alive 기본, `ASX_PROXY_ENABLE_H2=1`로 선택 |
| Codex 롤아웃이 임시 `CODEX_HOME`에 저장되고 SQLite를 파일별로 링크 | `asx codex` 세션 resume 불가, DB 열기 실패 | 프로필별 고정 홈, `sqlite_home`을 `~/.codex`로 지정 |
| grok OIDC 토큰 만료 시 갱신 없음 | 세션 도중 모든 요청 401 | 모든 프로바이더에서 401이면 강제 갱신 후 1회 재시도 |
| `/v1/models`가 매번 원격 카탈로그 새로고침 | 하네스·서브에이전트 시작마다 8초 | 10분 TTL, 백그라운드 갱신 |
| `tool_choice`가 wire 변환 없이 전달 | grok 서브에이전트·goal 보조 호출 400 | COMMON 정규화, 백엔드별 렌더링 |
| Claude `input_schema` 최상위 `oneOf` | grok 도구가 Claude 백엔드에서 400 | 스키마 병합 |
| Claude Code WebSearch가 grok 백엔드에서 결과 없음 | 검색 불가 | COMMON `web_search` 이벤트, xAI Responses로 검색 |
| 도구 결과 이미지 유실 | chat·Responses 백엔드에서 이미지 못 봄 | 이미지 user 메시지로 전달 |
| 업스트림 오류를 200 텍스트로 전달 | 하네스가 재시도·compact하지 못하고 오류를 기록에 남김 | wire별 오류 상태·프레임, 컨텍스트 초과는 compact 트리거 문구 |
| 이름 없는 도구 호출, 빈 call id, 빈 input | 다음 턴부터 계속 400 | 히스토리 정리, id 생성, 최소 input |
