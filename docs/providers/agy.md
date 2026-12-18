# Antigravity / Gemini (`agy`, alias `gemini`)

Frontend + backend. Google 쪽은 **Gemini `generateContent`** 와이어다. Chat Completions로 흉내 내지 않는다.

## 왜 이렇게 구현했나

- `agy` CLI(Antigravity)는 `GOOGLE_GEMINI_BASE_URL` + `~/.gemini/antigravity-cli/settings.json`의 `customModels` (`gemini-api://<host>/models/<id>`)로 커스텀 호스트를 받는다. 게이트웨이가 `:generateContent` / `:streamGenerateContent`를 그대로 받으면 CLI 스키마를 보존할 수 있다.
- **두 개의 upstream이 있다.** API 키는 공개 Gemini API(`generativelanguage.googleapis.com/v1beta`)를 쓰고, Antigravity OAuth는 **Code Assist v1internal**(`daily-cloudcode-pa.googleapis.com`)을 쓴다. 같은 generateContent 스키마지만 OAuth 요청은 `{project, model, userAgent, requestId, request}` 봉투로 싸이고, SSE 청크도 `{"response": {...}}`로 봉투된다. `User-Agent: antigravity/<ver> <platform>`가 없으면 403이다.
- same-family passthrough(OAuth)는 upstream 봉투를 벗겨(`createSseUnwrapper`) 에이전트에게 일반 generateContent SSE를 돌려준다. 그래야 `thoughtSignature`·`inlineData`·native tool이 바이트 단위로 보존된다.
- **gemini-3+는 replayed `functionCall` 파트의 `thoughtSignature`를 검증해 없으면 hard 400**이다. 외국 와이어(Responses `function_call`, Messages `tool_use`)에는 signature 필드가 없어서 cross-family 왕복에서 소실된다. COMMON 경로에서 signature는 세 갈래로 살아남는다:
  1. emit 시 `agy1.` 태그 부착 — 태그가 있으면 provenance가 증명되므로 cross-family rebuild에서도 재방출 (devin `dv1.` envelope과 같은 패턴). 네이티브 와이어로 나갈 땐 태그를 벗겨 원본 서명 유지.
  2. `call_id` → signature stash (`recordAgyCallSignature`/`agySignatureForCall`) — upstream이 발급한 `fn.id`(`call_<n>` 형태) 또는 name을 키로 기록. 에이전트가 call id를 echo하면 signature를 회수한다.
  3. 그래도 없으면 Google 공식 우회값 `skip_thought_signature_validator` — "클라이언트가 주입한 functionCall"용으로 문서화된 sentinel.
  same-family rebuild의 raw signature는 `preserveSignatures`로만 통과하고, 외국 서명은 계속 drop된다.
- `project`는 `loadCodeAssist`로 비동기 해석한다(consumer tier → `aicode-consumers`). `buildRequest`는 동기라 토큰별 캐시를 쓰고, cold 상태에서는 `default-cli-project`로 폴백한다(consumer 계정에서 동작 확인).
- `thought: true` 텍스트 파트는 사용자에게 보이는 콘텐츠가 아니다. COMMON `thinking`으로 올리고 `content` fallback에는 넣지 않는다. signature 없는 thinking 파트는 forged CoT가 되므로 재생하지 않는다.
- `google_search` 등 Gemini builtin은 function schema로 위장하면 실패한다. `native.kind = 'web_search' | 'gemini_builtin'`으로 raw 재생.
- Gemini Interactions / 실시간 WebSocket은 하네스가 안 치므로 구현하지 않는다 (`PROXY_PROTOCOL` 범위 밖). `v1internal:countTokens`는 다른 요청 shape를 받아 미지원 — CLI는 `usageMetadata`로 컨텍스트를 추적한다.

## Credential / login

| | |
|---|---|
| 소스 우선순위 | **vault-only**: 컨테이너 `/home/<u>/.gemini/antigravity-cli/antigravity-oauth-token` (OAuth) → `/home/<u>/.gemini/oauth_creds.json` (API key). host Keychain/파일/env는 읽지 않음 |
| OAuth 형태 | `{token: {access_token, refresh_token, token_type, expiry}, auth_method, id_token}` (`expiry`는 RFC3339 나노초) |
| 로그인 | `asx login agy`는 vault 안에서 bare `agy`를 interactive로 실행한다. `agy auth login` 같은 서브커맨드는 **없다** — TUI가 미인증 시 "Select login method" 화면(Google OAuth / GCP project)을 띄우고, OAuth는 URL 출력 + 코드 붙여넣기 방식이다(브라우저 불필요) |
| Refresh | `POST https://oauth2.googleapis.com/token` (refresh_token grant, Antigravity 공개 client_id/secret — 바이너리 내장). 회전된 토큰은 `antigravity-oauth-token` 파일에 merge 기록 (id_token·auth_method 보존). `invalid_grant` → `needsRelogin` |
| Quota | `POST /v1internal:retrieveUserQuotaSummary {project}`를 우선 사용하고(`bankedResets` 리셋 쿠폰 포함) `retrieveUserQuota`의 `buckets[]`로 폴백한다. `gemini`, `argon`, `claude` 공유 풀을 분리하고, 제공되는 경우 주기별 윈도우(`5h`/`7d`)를 표시한다. Auto는 현재 모델의 풀만 검사한다. |

구현: `src/providers/agy.ts`, `src/proxy/agy-codeassist.ts`.

## Vault

| | |
|---|---|
| 설치 | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` → `~/.local/bin/agy`, 바이너리를 harness bin으로 복사 |
| exec | `agy` (bare interactive — 로그인 선택 화면이 뜬다) |
| credential | OAuth: `/home/<u>/.gemini/antigravity-cli/antigravity-oauth-token` (file token storage — vault엔 D-Bus/keyring이 없어 항상 파일로 저장). API key: `/home/<u>/.gemini/oauth_creds.json` |

## Inference wire

**Agent (`asx agy`)**

- 감지: path에 `generateContent` (`:generateContent` / `:streamGenerateContent`) → 패밀리 `generateContent`
- Injection: 격리 `HOME`, `GOOGLE_GEMINI_BASE_URL=<gw>`, `settings.json` `customModels`에 `gemini-api://<host>/models/<id>` 등록, `agy models` 래퍼 스크립트, macOS `security` stub (host Keychain 차단)
- Bypass: `--dangerously-skip-permissions`

**Backend — OAuth (Code Assist v1internal)**

```text
POST https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse
Authorization: Bearer <access_token>
User-Agent: antigravity/1.104.0 linux/arm64

{project, model, userAgent: "antigravity", requestId: "agent-<uuid>",
 request: {<GenerateContentRequest>}}
```

응답 SSE: `data: {"response": {<GenerateContentResponse>}, "traceId": ...}` — passthrough는 `response` 키를 벗겨 파이프하고(`createSseUnwrapper`), COMMON은 `j.response ?? j`로 파싱한다. 게이트웨이는 agy OAuth 401 시 force-refresh + 1회 재시도한다.

**Backend — API key**

```text
POST https://generativelanguage.googleapis.com/v1beta/models/<model>:streamGenerateContent?alt=sse
x-goog-api-key: <key>
```

**GenerateContentRequest 매핑**

- `contents[].parts`: `text` / `inlineData` / `functionCall` / `functionResponse` — assistant tool call은 `role: 'model'` + `functionCall` 파트(+ `thoughtSignature`), tool 결과는 `role: 'user'` + `functionResponse` 파트 (`response.output` 문자열 우선)
- `systemInstruction` ← COMMON `system`
- `generationConfig.thinkingConfig.includeThoughts` ← COMMON `thinking` / effort
- role: Gemini `model` ↔ COMMON `assistant`
- upstream이 `functionCall.id`(`call_<n>`)를 발급하면 COMMON `tool_call.id`로 올라가 에이전트의 call_id가 된다 — signature stash의 키

## COMMON / passthrough

agy→agy/gemini passthrough. OAuth면 Code Assist 봉투 + `response` unwrap 파이프, API key면 generativelanguage 직행. non-stream `:generateContent`(OAuth)는 봉투 이점이 없어 COMMON 폴백. 교차 시 모르는 builtin은 drop (가짜 function 금지). `sniffUsage`는 봉투형(`j.response.usageMetadata`)도 읽는다.

교차 와이어의 tool `parameters`는 proto `Schema`가 못 받는 JSON-Schema 구문을 `sanitizeGeminiSchema`로 정규화한다: `type` 배열(union) → 첫 non-null 타입 + `nullable`, `anyOf`/`oneOf` → 첫 non-null 변형 merge, `allOf` → 병합, `const` → `enum`, properties pair-list(`[{name,value}]`) → map, 미지원 키(`additionalProperties`, `$schema`, `$ref`, vendor 필드) → strip. 모든 키가 빠진 노드는 `{type:'object'}`로 폴백. Codex/MCP 툴이 내보내는 `cannot start list` / `Unknown name` 400 방지용.

또한 Code Assist는 서버측 builtin(`google_search` 등)과 function calling을 혼용할 수 없다 — `tool_config.include_server_side_tool_invocations`를 요구하는 400을 내지만 해당 필드를 어떤 형태로 보내도 거부한다. `geminiToolsFromCommon`은 functionDeclarations가 있으면 builtin을 drop한다(함수가 없을 때만 방출). same-family agy passthrough는 원본 tools를 그대로 파이프하므로 영향 없음.

## Models

`asx agy models`는 주입된 카탈로그를 보여 준다. 내장 피커가 커스텀 모델을 무시하는 버전은
`asx agy --model '<표시된 ID>'`로 실행한다. 기본은 Antigravity와 backend-only 제공자이며
`asx agy -am models`로 범위를 넓힌다. Auto가 켜진 모델은 `[auto]` 항목을 쓰고,
`--model`에는 현재 카탈로그에 표시된 표기를 사용한다.

- OAuth: `POST /v1internal:fetchAvailableModels {project}` → `{models: {id: {displayName, maxTokens, quotaInfo, isInternal, recommended}}}`. `isInternal`·`chat_*`·`tab_*` 제외. `recommended` 우선 + variant(`-high`>`-medium`>`-tiered`>`-low`>`-extra-low`>`-lite`) 순 — effort 변형은 picker에서 base id로 collapse되므로 강한 변형이 대표가 되도록 정렬
- API key: `GET generativelanguage.googleapis.com/v1beta/models` — `generateContent` 지원만
- 기본값 `gemini-2.5-pro`, `2.5-flash`, `2.0-flash`, `1.5-pro`. `ASX_AGY_MODELS`

## 파일

- `src/providers/agy.ts` — login / usage / quota pooling / expiry / refresh
- `src/proxy/agy-codeassist.ts` — Code Assist 공유 클라이언트 (인증·프로젝트·봉투·모델·쿼터) + signature stash/태깅
- `src/proxy/adapters/agy.ts` — wire 변환 + backend
- `src/proxy/passthrough.ts` — same-family rewrite + `createSseUnwrapper`
