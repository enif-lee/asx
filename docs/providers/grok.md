# Grok / xAI (`grok`, alias `xai`)

Frontend + backend. 한 제공자에 **OIDC 구독**과 **API key** 두 업스트림이 있다.

모델 목록은 Grok과 backend-only 제공자가 기본이다. 다른 하네스 제공자는 `-am`으로 포함한다. 주입된 `allowed_models`에는 켜진 `[auto]` 항목이 먼저 나오고, 명시 실행 모델은 별도로 유지된다.

## 왜 이렇게 구현했나

- Grok CLI는 `GROK_HOME/config.toml`의 모델별 `base_url` + `api_key`로 커스텀 엔드포인트를 받는다. Chat Completions라 Pi와 같은 에이전트 어댑터를 쓸 수 있다.
- 구독 로그인은 `grok login` → `~/.grok/auth.json`의 issuer-keyed JWT. 이 JWT를 `api.x.ai`에 보내면 Cloudflare/권한에 막힌다. CLI가 쓰는 호스트는 **`cli-chat-proxy.grok.com`** 이고, 헤더 세트(`X-XAI-Token-Auth`, `x-grok-client-version`, `User-Agent: grok-shell/…`, `x-grok-model-override`)가 없으면 거부한다.
- `xai-…` 키는 공개 `https://api.x.ai/v1/chat/completions`로 보낸다. credential이 `ey…`로 시작하면 OIDC, 아니면 key — 어댑터가 분기한다.
- OIDC refresh는 `POST <oidc_issuer>/oauth2/token`. **grok-cli와 같은 헤더가 없으면 Cloudflare가 막는다.**
- 스트림만 안정적이다. grok-build는 `reasoning_content` 델타를 `content`보다 먼저 보낸다 → COMMON `thinking_delta`.
- 에이전트 포맷터는 COMMON `error`를 `delta.content`(`[asx-proxy] …`)로 내보낸 뒤 `stop`한다. 빈 200으로 삼키지 않는다.
- Chat Completions function tool만 전달한다. native builtin은 이 와이어에 없어 drop.
- **`/v1/responses`는 두 번째 네이티브 와이어다.** CLI의 서버사이드 `web_search` 툴이 `{base}/v1/responses`에 POST하고 응답의 `web_search_call` 아이템을 소비한다. COMMON으로 트랜스코딩하면 실검색이 사라지고 모델이 결과를 "생성"한다 — `providerServesFamily`가 grok의 responses 패밀리를 인정하고 `rewriteGrokResponses`가 업스트림 `/responses`로 무가공 passthrough한다.
- 관리되는 Grok 세션의 보조 호출(`session_summary`/`web_search` 등)은 피커 항목과 다른 내부 모델 ID를 쓴다. 게이트웨이는 같은 대화에서 마지막으로 선택한 계정·모델 또는 해당 Auto 풀을 따른다. 선택 이력이 없으면 실행 모델을 쓴다. 서버 검색을 지원하지 않는 계정이면 HTTP 400으로 응답하며 다른 Grok 계정으로 넘기지 않는다 (`src/proxy/inject.ts`, `src/gateway/server.ts`).
- web_search 업스트림 지연은 호출당 **18~143s로 극도로 가변** (cli-chat-proxy 직접 계측). grok→grok 벤치에서 native vs ASX 시간 차이의 대부분은 전송 오버헤드가 아니라 모델이 검색을 몇 번 호출했는지의 분산이다 — 턴당 프록시 오버헤드는 1초 미만.

## Credential / login

| | |
|---|---|
| 소스 | **vault-only**: 컨테이너 `/home/<u>/.grok/credentials.json` (fallback `auth.json`)의 issuer-keyed JWT. host `~/.grok`/env는 읽지 않음 |
| OIDC 형태 | `{ "<issuer>::<uuid>": { key, refresh_token, oidc_issuer, oidc_client_id, expires_at, email? } }` |
| 로그인 | `grok login` |
| Refresh | issuer token endpoint + grok-cli 헤더. 회전된 credential은 vault에만 기록 |
| Usage (OIDC) | `GET https://cli-chat-proxy.grok.com/v1/billing` + `?format=credits` — 주간 풀, 제품별 7d, 월간 $, prepaid. `creditUsagePercent`는 정수 %이고 proto3 JSON이 0을 생략하므로, `currentPeriod`만 있고 필드가 없으면 0% |
| Usage (key) | `GET https://api.x.ai/v1/api-key` + models rate-limit 헤더 |

구현: `src/providers/key-adapter.ts` (`createKeyAdapter('grok')`).

## Vault

| | |
|---|---|
| 설치 | `curl -fsSL https://x.ai/cli/install.sh \| bash` (`GROK_BIN_DIR=/opt/asx-harnesses/bin`). 인스톨러가 `/usr/local/bin/grok` → root 0700 홈 심볼릭 링크를 만들어 vault 유저가 실행 못 하므로 **바이너리를 복사해 정규화** |
| exec | 항상 `grok login` (어댑터 커맨드 무시) |
| credential | `/home/<u>/.grok/credentials.json` (fallback `auth.json`) |

## Inference wire

**Agent (`asx grok`)**

- 감지: `POST /v1/chat/completions` (UA에 `codex` 없으면 grok)
- Injection: scratch `GROK_HOME` (inherited `GROK_HOME` is ignored so asx never overwrites the user profile). `sessions`/`hooks`/`skills` 등은 호스트 `~/.grok`에 심링크. `config.toml`은 복제 후 `[models].default`·`allowed_models`·`session_summary`/`web_search`/`image_description`/`prompt_suggestion`·`[model."<id>"]`·`permission_mode`·`fork_secondary_model`·`prompt_suggestions=false`만 덮어씀. 턴마다 도는 ghost suggestion이 thinking-only로 끝나면 Grok이 `Empty response`를 띄운다. dummy `api_key` + `allowed_models`로 grok 1.0 퍼스트파티 `grok-4.6`/`grok-4.5`의 cli-chat-proxy 세션 경로를 막음 — 제목/recap/fork가 그 경로로 빠지면 첫 턴 이후 세션이 끊긴다. `auth.json`은 공유하지 않음.
- 패밀리 `chat-completions` — Pi·ZAI와 같음

**Backend OIDC**

```text
POST https://cli-chat-proxy.grok.com/v1/chat/completions
Authorization: Bearer <JWT>
X-XAI-Token-Auth: xai-grok-cli
x-grok-client-version: <cli version>
x-grok-client-identifier: grok-shell
User-Agent: grok-shell/<ver> (macos; aarch64)
x-grok-model-override: <model>
```

**Backend API key**

```text
POST https://api.x.ai/v1/chat/completions
Authorization: Bearer xai-…
```

바디: 표준 Chat Completions + `reasoning_effort`. `stream: true`.  
SSE: `delta.content`, `delta.reasoning_content`, `delta.tool_calls[]`, `data: [DONE]`.

## COMMON / passthrough

grok/pi/zai는 같은 패밀리. `asx grok` → grok/zai 계정은 passthrough. `asx grok` → claude/codex는 COMMON.

## Models

OIDC: `GET https://cli-chat-proxy.grok.com/v1/models`. Key: `GET https://api.x.ai/v1/models`. 기본값 `grok-build`. `ASX_GROK_MODELS`.

## 파일

- `src/providers/key-adapter.ts`
- `src/proxy/adapters/grok.ts`
