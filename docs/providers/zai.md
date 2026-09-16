# Z.AI (`zai`, alias `glm`)

Backend only. 네이티브 ZAI 코딩 에이전트를 ASX가 띄우지 않는다. 다른 하네스(특히 grok/pi Chat Completions)가 GLM 구독을 쓰게 하는 키 제공자다.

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
