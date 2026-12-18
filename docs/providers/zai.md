# Z.AI (`zai`, alias `glm`)

Backend only. 네이티브 ZAI 코딩 에이전트를 ASX가 띄우지 않는다. 다른 하네스(특히 grok/pi Chat Completions)가 GLM 구독을 쓰게 하는 키 제공자다.

Z.AI는 backend-only라 `asx claude`, `asx codex` 등 자체 백엔드가 있는 하네스에서도 기본 피커에 포함된다. `web/mo` 한도는 토큰 추론의 Auto 전환 조건이 아니다.

## WebSearch in Claude Code and Codex

`asx login zai <name>`으로 GLM Coding Plan 키를 등록하고 피커에서 해당 계정의
모델을 선택한다. Claude Code의 WebSearch 보조 요청 및 강제 Responses 검색을
ASX가 [Z.AI Web Search MCP](https://docs.z.ai/devpack/mcp/search-mcp-server)로
실행한다. Codex는 평소와 같이 Responses 요청에 `web_search`를 선언한다.
Gateway가 Z.AI 계정을 선택하면 GLM에 `web_search_prime` 함수를 제공하고,
GLM이 검색을 호출하면 그 계정으로 검색한 결과를 GLM에 돌려준다.
Z.AI에서는 Codex의 기본 `cached` 모드도 라이브 검색을 사용한다.
검색어가 Z.AI에 전송되고 해당 계정의 검색 쿼터를 사용한다.
Codex의 `disabled` 모드에서는 검색 도구가 제공되지 않는다.

실제 검색 결과를 각 CLI의 형식으로 돌려주며, 일반 대화에 선택적 검색 도구가
포함됐다는 이유로 미리 검색하지 않는다. Claude WebSearch의 `allowed_domains`에는 일반 호스트명을 지정할 수 있다. 한 번만 검색하고
허용 호스트 또는 그 하위 도메인의 결과 URL만 반환한다. 일치하는 URL이 없으면 빈 결과다.
Claude Code가 별도로 실행하는 `WebFetch`의 [도메인 안전 검사](https://code.claude.com/docs/en/data-usage#webfetch-domain-safety-check)는 바뀌지 않는다.
그 밖의 도메인 필터(경로·차단 목록·Codex 필터), 기간 필터, 명시적 `indexed` 모드,
페이지 열기나 이미지 검색은 지원하지 않는다. 필터를 무시하거나 다른 계정·
과금 API로 우회하지 않는다. 검색 쿼터 소진은 토큰 추론 계정의 전환을 유발하지
않는다.

## 왜 이렇게 구현했나

- Z.AI coding PaaS는 OpenAI Chat Completions와 거의 같다. 새 agent 어댑터 없이 `chat-completions` 패밀리로 grok/pi와 passthrough할 수 있다.
- 공식 “ZAI CLI login”이 없다. `asx login zai`가 키를 받아 `/paas/v4/models`로 검증한 뒤 vault에 넣는다. `HARNESS_RECIPES.zai.kind === 'api-token'` — `ensureHarness`는 which/npm를 호출하지 않는다.
- thinking 컨트롤이 OpenAI `reasoning_effort`가 아니라 **`thinking: { type: 'enabled'|'disabled' }`** 다. glm-5.x 계열.
- **기본은 off.** GLM-5.x는 `reasoning_content`를 먼저 스트리밍하고 `thinking`이 켜져 있으면 `content`가 늦거나 안 온다. same-family grok/cursor는 빈 응답처럼 실패한다. passthrough(`rewriteChat`)는 에이전트가 `thinking`을 안 보낸 한 `disabled`를 주입한다. COMMON(`zaiBackend.buildRequest`)도 `thinking.enabled` 또는 non-off `reasoningEffort`가 있을 때만 on. 교차 패밀리는 항상 off.
- 내장 폴백 모델 `glm-5.2` / `glm-5.2[1m]`는 `effort: 'high'`라 COMMON에서 thinking이 켜질 수 있다. 라이브 카탈로그 모델은 effort가 없으면 off.
- 과부하는 HTTP 429가 아니라 **200 바디** `{ error: { code: "1305" } }` 로 온다. 일반 재시도가 놓치므로 `BackendAdapter.isRetryable`이 1301/1302/1304/1305와 overload 문구를 본다.
- models 응답이 oldest-first라 `rankZaiModelId`로 flagship을 앞으로 보낸다.

## Credential / login

| | |
|---|---|
| 소스 | 프롬프트 또는 `ASX_ZAI_API_KEY` / `ZAI_API_KEY` |
| 형태 | raw API key 문자열 |
| 로그인 | `ProviderAdapter.login` — CLI exec 없음 |
| Usage | `GET https://api.z.ai/api/monitor/usage/quota/limit` — `limits[]`의 `TOKENS_LIMIT`/`CREDIT_LIMIT` (unit 3 → `5h`, unit 6 → `7d`) + `TIME_LIMIT` (월간 web-search/reader/zread → `web/mo`). `percentage`는 **used%** (카운트 `usage`/`currentValue`/`remaining` 우선). `nextResetTime`은 epoch-ms → ISO |
| User | 없음 (키만) |

구현: `src/providers/key-adapter.ts` (`createKeyAdapter('zai')`).

## Vault

`resolveVaultLoginPlan('zai'|'glm')` → `{ kind: 'api-token', provider: 'zai' }`. 바이너리 설치/exec 없음. 키는 vault 유저 홈 기본 경로(`~/.zai/credentials.json` 패턴)에만 저장.

## Inference wire

```text
POST https://api.z.ai/api/coding/paas/v4/chat/completions
Authorization: Bearer <key>
Accept-Language: en-US,en
```

```json
{
  "model": "glm-5.3-flash",
  "messages": […],
  "stream": true,
  "thinking": { "type": "disabled" }
}
```

에이전트가 명시한 `thinking: { type: "enabled" }`는 그대로 유지한다.

스트림은 Chat Completions와 동일. native builtin 없음.

## COMMON / passthrough

패밀리 `chat-completions`. grok/pi → zai는 passthrough (thinking 미지정 시 disabled 주입). claude/codex → zai는 COMMON (thinking 기본 off, signature drop, Claude builtin drop).

### Codex 전용 Responses 엔드포인트

Z.AI는 coding PaaS와 별도로 **OpenAI Responses 와이어**를 `https://api.z.ai/api/v1`에 노출한다 (docs.z.ai/devpack/tool/codex). 네이티브 codex가 `wire_api = "responses"` + `experimental_bearer_token` + `model_catalog_json` 조합으로 직결 가능 — 벤치에서 native ~32.8s med vs ASX ~32.4s med로 passthrough 동급 확인 (2026-09-16).

## Models

`GET https://api.z.ai/api/coding/paas/v4/models` — 로그인 검증에도 사용. 기본값 `glm-5.2`, `glm-5.2[1m]`, `glm-4.5-air`. `ASX_ZAI_MODELS`.

## 파일

- `src/providers/key-adapter.ts`
- `src/proxy/adapters/zai.ts`
