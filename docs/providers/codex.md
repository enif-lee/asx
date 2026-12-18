# Codex (`codex`)

Frontend + backend. ChatGPT 구독을 **Responses API**로 쓰는 경로. OpenAI 공개 Chat Completions가 아니다.

## 왜 이렇게 구현했나

- Codex CLI는 `CODEX_HOME` + `config.toml`의 `model_provider` / `wire_api = "responses"` / `base_url`로 커스텀 프록시를 받는다. 게이트웨이를 Responses 엔드포인트로 노출하면 CLI를 패치하지 않아도 된다.
- 실제 구독 추론은 `api.openai.com`이 아니라 **`chatgpt.com/backend-api/codex/*`** 다. CLI가 쓰는 헤더(`chatgpt-account-id`, `originator: codex_cli_rs`, `OpenAI-Beta: responses=experimental`)를 그대로 재현해야 한다. 공개 Responses와 바디는 비슷하지만 계정·세션 제약이 다르다.
- COMMON 어댑터는 upstream에 `stream: true`로 보내며 비스트림 클라이언트용 응답은 누적해 만든다.
- COMMON과 일반 passthrough는 backend 제약에 맞게 `store: false`를 사용한다. 계정 고정 native relay는 이 어댑터를 거치지 않는다.
- `developer` 롤은 COMMON에 없어서 instructions로 접는다. namespace 툴 그룹(`multi_agent_v1`)은 교차 경로에서 `${ns}__${name}`으로 flatten하고, 응답에서 다시 쪼갠다. same-family Codex는 flatten하지 않고 바이트 파이프.

## Credential / login

| | |
|---|---|
| 소스 | **vault-only**: 컨테이너 `/home/<u>/.codex/auth.json` (host `~/.codex`는 읽지 않음) |
| 형태 | `{ tokens: { access_token, id_token, account_id, refresh_token } }` |
| 로그인 | `codex login --device-auth` |
| Refresh | idle(non-run) 계정은 `POST https://auth.openai.com/oauth/token` (`client_id=app_EMoamEEZ73f0CkXaXp7hrann`, `grant_type=refresh_token`)으로 직접 갱신 후 `auth.json`에 atomic write(`refresh_token` 미존재 시 비동기 `codex doctor --summary` 폴백) |
| Usage | `GET https://chatgpt.com/backend-api/wham/usage` — `primary_window`/`secondary_window` (`18000`→5h, `604800`→7d). Plus는 둘 다, Pro는 7d만. `GET https://chatgpt.com/backend-api/wham/rate-limit-reset-credits` — 리셋 쿠폰 잔여 수량 및 만료 시각 |
| User | plan은 `id_token` JWT의 `https://api.openai.com/auth` claim의 `chatgpt_plan_type` |

구현: `src/providers/codex.ts`.

## Vault

| | |
|---|---|
| 설치 | npm `@openai/codex` |
| exec | `codex login --device-auth` |
| credential | `/home/<u>/.codex/auth.json` |

## Inference wire

**Agent (`asx codex`)**

- 감지: `POST /v1/responses`. UA에 `codex`가 있는 `/chat/completions`도 소스를 codex로 본다 (바디 스키마는 path가 우선 — `wireFamilyForPath`).
- Injection: scratch `CODEX_HOME`. 세션/스킬/에이전트는 호스트 `~/.codex` 심링크. `config.toml`은 복제 후 `model_provider`/`base_url` 덮어씀. dummy `auth.json`은 공유하지 않음.
- 계정 지정 없이 실행하면 사용 가능한 Codex 계정(활성 계정 우선)으로 시작한다. 피커에는 Codex와 Z.AI 같은 backend-only 제공자가 보이며 다른 하네스의 계정은 `-am`으로 포함한다. `[auto]` 항목은 먼저 표시되지만 직접 지정한 `--model`은 유지한다. [Auto 라우팅](../../ARCHITECTURE.md#auto-routing) 참조.
- 피커가 단일 Codex 계정으로 제한되고 Auto/모델 제외가 없으면 계정 고정 native relay를 사용할 수 있다. 이때 upstream 모델 메타데이터와 Responses 웹소켓을 relay한다. 그 외에는 모델 인식 URL과 ASX 카탈로그를 사용한다. 별도 `/alpha/search`는 현재 선택에 따르며 Codex 또는 [Z.AI 계정](./zai.md#websearch-in-claude-code-and-codex)을 지원한다.
- Bypass: `--yolo` (`--dangerously-bypass-approvals-and-sandbox`의 alias).

**Backend (검증된 계약, Pro 2026-06)**

```text
POST https://chatgpt.com/backend-api/codex/responses
Authorization: Bearer <access_token>
chatgpt-account-id: <account_id>
OpenAI-Beta: responses=experimental
originator: codex_cli_rs
Accept: text/event-stream
```

바디 요지:

```json
{
  "model": "gpt-5.6-sol",
  "instructions": "…",
  "input": [{ "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "…" }] }],
  "stream": true,
  "store": false,
  "tools": [{ "type": "function", "name": "…", "parameters": {} }],
  "reasoning": { "effort": "high" }
}
```

SSE: `response.output_text.delta` / `.done`, `response.output_item.added|done` (`function_call`), `response.function_call_arguments.delta`, `response.completed`.

이미지: `input_image` / `output_image` (data URL). reasoning item은 COMMON rebuild 때 drop (교차 경로). same-family는 passthrough로 보존.

native: `web_search` → `{type:'web_search'}`, `codex_builtin` → raw. 그 외 builtin drop.

### 제약 (2026-09 벤치에서 확정)

- **custom/freeform 툴**: codex의 `apply_patch`는 `{type:'custom'}` (raw text input, JSON args 아님). function으로 flatten해 빈 schema를 내면 모델이 빈 인자로 호출 → 하네스가 거부 → 모델이 네이티브 툴로 우회하며 세션이 깨진다. COMMON에서는 `{input: string}` required 스키마 + `native.codex_custom`으로 왕복 보존하고, tool call은 `custom_tool_call` 스트림 아이템으로 역변환, 히스토리는 `{"input":…}`로 재생한다.
- **effort 상속**: `~/.codex/config.toml`의 `model_reasoning_effort`가 `shareHarnessHome`을 통해 주입된 홈에 그대로 상속되어 **모든 요청**에 적용된다. `xhigh`는 같은 작업에서 `high-fast` 대비 ~2.3배 느리다 (grok-4.6 계측) — "프록시가 느리다"는 리포트는 모델 라우팅보다 effort 불일치를 먼저 의심.
- **서버사이드 `web_search`는 실행형 백엔드에서만 동작**: codex는 응답에 `web_search_call` 아이템을 기대한다. Cursor 같은 비실행 백엔드에 가짜 MCP function을 주입하지 않는다. 검색이 필수인 요청은 지원되지 않는 계정에서 오류가 난다.

## ASX 밖에서 세션 이어가기

같은 작업 디렉터리에서 평소 Codex 계정으로 실행한다. 네이티브 제공자로 저장된
세션은 `codex resume <session-id>`로 이어갈 수 있다. Codex 0.171.0은 `resume`에서
세션의 제공자를 유지하므로 `asx-proxy` 세션은 `codex fork <session-id> -m <native-model>`로
포크한다. 새 스레드 ID가 생긴다. ASX는 지정된 `CODEX_HOME`을 원본 기록 위치로 사용한다.

## COMMON / passthrough

패밀리 `responses`. codex→codex passthrough는 URL·계정 헤더·모델 id만 바꾸고 `store`/`stream` 제약을 보정한다.

## Models

`GET https://chatgpt.com/backend-api/codex/models` (Bearer + `ChatGPT-Account-Id`). 내장 폴백: `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`. `ASX_CODEX_MODELS`.

## 파일

- `src/providers/codex.ts`
- `src/proxy/adapters/codex.ts`
