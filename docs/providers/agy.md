# Antigravity / Gemini (`agy`, alias `gemini`)

Frontend + backend. Google 쪽은 **Gemini `generateContent`** 와이어다. Chat Completions로 흉내 내지 않는다.

## 왜 이렇게 구현했나

- `agy` CLI(Antigravity)는 `GOOGLE_GEMINI_BASE_URL` + `~/.gemini/antigravity-cli/settings.json`의 `customModels` (`gemini-api://<host>/models/<id>`)로 커스텀 호스트를 받는다. 게이트웨이가 `:generateContent` / `:streamGenerateContent`를 그대로 받으면 CLI 스키마를 보존할 수 있다.
- 공개 Gemini API와 Antigravity OAuth는 같은 generateContent 바디를 쓴다. 인증만 다르다: OAuth면 Bearer `access_token`, 키면 `x-goog-api-key` 또는 `?key=`.
- Gemini Interactions / 실시간 WebSocket은 하네스가 안 치므로 구현하지 않는다 (`PROXY_PROTOCOL` 범위 밖).
- `thought: true` 텍스트 파트는 사용자에게 보이는 콘텐츠가 아니다. COMMON `thinking`으로 올리고 `content` fallback에는 넣지 않는다.
- `google_search` 등 Gemini builtin은 function schema로 위장하면 실패한다. `native.kind = 'web_search' | 'gemini_builtin'`.
- 쿼터 API가 없다. `getUsage`는 세션(email / token expiry / 마스킹된 키)만 보여 주고 `getQuotas`는 없다.
- `isExpired`는 항상 false, `refresh` 미구현.
- macOS에서 `agy`가 `security`를 호출하므로 launch는 격리 HOME + stub을 넣는다.

## Credential / login

| | |
|---|---|
| 소스 우선순위 | **vault-only**: 컨테이너 `/home/<u>/.gemini/oauth_creds.json` 또는 API key. host Keychain/파일/env는 읽지 않음 |
| 로그인 | `asx login agy`는 Gemini API key 프롬프트(키는 컨테이너에만 저장). vault OAuth plan은 `agy auth login`도 실행할 수 있다 |
| User | vault credential의 `id_token` JWT `email` |

구현: `src/providers/agy.ts`.

## Vault

| | |
|---|---|
| 설치 | `curl -fsSL https://antigravity.google/cli/install.sh \| bash`, 바이너리를 harness bin으로 복사 |
| exec | `agy auth login` |
| credential | `/home/<u>/.gemini/oauth_creds.json` |

## Inference wire

**Agent (`asx agy`)**

- 감지: path에 `generateContent` (`:generateContent` / `:streamGenerateContent`)
- Injection: 격리 `HOME`, `GOOGLE_GEMINI_BASE_URL=<gw>`, `settings.json` `customModels`, `agy models` 래퍼, macOS `security` stub
- Bypass: `--dangerously-skip-permissions`
- 패밀리 `generateContent`

**Backend**

```text
POST https://generativelanguage.googleapis.com/v1beta/models/<model>:streamGenerateContent?alt=sse
Authorization: Bearer <access_token>   # 또는 x-goog-api-key
```

`contents[].parts`: `text` / `inlineData` / `functionCall` / `functionResponse`.  
`systemInstruction`은 COMMON `system`.  
`thinkingConfig`는 COMMON `thinking` / effort에서 매핑.  
스트림: generateContent SSE (`candidates[0].content.parts`).

role: Gemini `model` ↔ COMMON `assistant`. tool 결과는 `role: user` + `functionResponse`.

## COMMON / passthrough

agy→agy/gemini passthrough. 이미지(`inlineData`)·thought·google_search가 같은 패밀리에서 보존된다. 교차 시 thought signature 개념이 없어 thinking text만 선택적으로 살리고, 모르는 builtin은 drop.

## Models

`GET https://generativelanguage.googleapis.com/v1beta/models` — `generateContent` 지원만. 기본값 `gemini-2.5-pro`, `2.5-flash`, `2.0-flash`, `1.5-pro`. `ASX_AGY_MODELS`.

## 파일

- `src/providers/agy.ts`
- `src/proxy/adapters/agy.ts`
