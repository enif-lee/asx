# Codex (`codex`)

Frontend + backend. ChatGPT 구독을 **Responses API**로 쓰는 경로. OpenAI 공개 Chat Completions가 아니다.

## 왜 이렇게 구현했나

- Codex CLI는 `CODEX_HOME` + `config.toml`의 `model_provider` / `wire_api = "responses"` / `base_url`로 커스텀 프록시를 받는다. 게이트웨이를 Responses 엔드포인트로 노출하면 CLI를 패치하지 않아도 된다.
- 실제 구독 추론은 `api.openai.com`이 아니라 **`chatgpt.com/backend-api/codex/*`** 다. CLI가 쓰는 헤더(`chatgpt-account-id`, `originator: codex_cli_rs`, `OpenAI-Beta: responses=experimental`)를 그대로 재현해야 한다. 공개 Responses와 바디는 비슷하지만 계정·세션 제약이 다르다.
- 비스트림 Responses를 Codex 백엔드가 안정적으로 주지 않아 서버가 **항상 stream:true**로 올리고 비스트림 에이전트에는 누적해서 돌려준다.
- `store: true`는 ChatGPT 쪽에 대화를 남긴다. 게이트웨이는 매 요청 `store: false` — vault credential로 남의 세션을 만들지 않기 위함.
- `developer` 롤은 COMMON에 없어서 instructions로 접는다. namespace 툴 그룹(`multi_agent_v1`)은 교차 경로에서 `${ns}__${name}`으로 flatten하고, 응답에서 다시 쪼갠다. same-family Codex는 flatten하지 않고 바이트 파이프.

## Credential / login

| | |
|---|---|
| 소스 | **vault-only**: 컨테이너 `/home/<u>/.codex/auth.json` (host `~/.codex`는 읽지 않음) |
| 형태 | `{ tokens: { access_token, id_token, account_id, refresh_token } }` |
| 로그인 | `codex login --device-auth` |
| Refresh | 컨테이너 안에서 `codex doctor --summary` → `codex login status` (vault 유저 home의 auth.json을 in-place) |
| Usage | `GET https://chatgpt.com/backend-api/wham/usage` — `primary_window`/`secondary_window` (`18000`→5h, `604800`→7d). Plus는 둘 다, Pro는 7d만 |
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
- Bypass: `--dangerously-bypass-approvals-and-sandbox`.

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
- **서버사이드 `web_search`는 실행형 백엔드에서만 동작**: codex는 응답에 `web_search_call` 아이템을 기대한다. cursor 같은 비실행 백엔드로 트랜스코딩되면 MCP function_call로만 보여 모델 지식/폴백에 의존한다.

## COMMON / passthrough

패밀리 `responses`. codex→codex passthrough는 URL·계정 헤더·모델 id만 바꾸고 `store`/`stream` 제약을 보정한다.

## Models

`GET https://chatgpt.com/backend-api/codex/models` (Bearer + `ChatGPT-Account-Id`). 기본값: `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`. `ASX_CODEX_MODELS`.

## 파일

- `src/providers/codex.ts`
- `src/proxy/adapters/codex.ts`
