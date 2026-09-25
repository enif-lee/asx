# Claude (`claude`, alias `claude-code`)

Frontend + backend. 가장 완전한 제공자: 공식 Messages 와이어, OAuth 구독 추론, usage API, vault npm 설치.

## 왜 이렇게 구현했나

- Claude Code CLI가 이미 `ANTHROPIC_BASE_URL`을 받는다. 게이트웨이를 그 URL로 주면 **공식 Messages 스키마**를 그대로 쓸 수 있다. 전용 RPC를 만들 이유가 없다.
- 백엔드는 개인 API key가 아니라 **Claude Code OAuth 구독**이다. `claude auth login`이 남기는 `claudeAiOauth`를 Bearer로 보내고 `anthropic-beta: claude-code-20250219,oauth-2025-04-20`를 붙여야 구독 엔드포인트가 연다. 일반 `x-api-key` 경로와 섞지 않는다.
- 교차 와이어에서 extended thinking을 켜면, 에이전트가 Anthropic thinking block + signature를 저장하지 못해 다음 턴에 **hard 400** (`thinking blocks cannot be modified`)이 난다. 그래서 cross-family는 thinking을 끈다. same-family(claude→claude)는 passthrough로 서명 블록을 그대로 파이프한다.
- 첫 system 블록은 Claude Code identity여야 한다 (`CLAUDE_CODE_ID`: `You are Claude Code, Anthropic's official CLI for Claude.`). 없으면 구독 추론이 거부하거나 `/v1/messages` 429가 난다. passthrough(`withClaudeCodeIdentity`)와 COMMON(`claudeBackend.buildRequest`) 모두 자동 삽입한다.
- 기본 `User-Agent: claude-code/2.1.69` (에이전트가 보낸 UA가 있으면 그걸 유지). usage API도 `claude-code/*` UA를 쓴다.
- Opus 4.7/4.8·Fable 5는 `temperature`/`top_p`/`top_k`를 400으로 거절한다. 백엔드는 이 필드를 보내지 않는다. Fable은 thinking disable도 거부하므로 필드를 생략한다.

## Credential / login

| | |
|---|---|
| 소스 | **vault-only**: 컨테이너 `/home/<u>/.claude/.credentials.json` (fallback `.claude.json`). host Keychain/파일은 읽지 않음 |
| 저장 형태 | `{ claudeAiOauth: { accessToken, refreshToken, expiresAt, rateLimitTier, subscriptionType } }` |
| 대안 | `asx login claude --long-lived` → `{ type: 'claude-code-oauth-token', token }` |
| 로그인 | `claude auth login` |
| Refresh | `POST https://console.anthropic.com/v1/oauth/token` (refresh_token grant, Claude Code client_id). 회전된 credential은 vault에만 기록 |
| Usage | `GET https://api.anthropic.com/api/oauth/usage` → `five_hour` / `seven_day` |

구현: `src/providers/claude-code.ts`.

## Vault

| | |
|---|---|
| 설치 | npm `@anthropic-ai/claude-code` → `/opt/asx-harnesses` (`harness-install.ts`) |
| exec | `claude auth login` |
| credential 경로 | `/home/<u>/.claude/.credentials.json` (fallback `/home/<u>/.claude.json`) |

## Inference wire

**Agent (호스트 `asx claude`)**

- 감지: `POST /v1/messages` (`detectSourceProvider`, `wireFamilyForPath` → `messages`)
- Injection: scratch `CLAUDE_CONFIG_DIR`. 세션/훅/플러그인/스킬은 `~/.claude` 심링크. `settings.json`은 복제. dummy `.credentials.json`. `ANTHROPIC_BASE_URL=<gw>` + 슬롯 리맵 + gateway discovery
- `count_tokens`: same-family면 upstream `/v1/messages/count_tokens`로 전달

**Backend**

```text
POST https://api.anthropic.com/v1/messages?beta=true
Authorization: Bearer <oauth accessToken>
anthropic-version: 2023-06-01
anthropic-beta: claude-code-20250219,oauth-2025-04-20
User-Agent: claude-code/2.1.69
```

요청 tools: function은 `{name, description, input_schema}`. builtin은 `{type: 'web_search_20250305'|'bash_20250124'|…, name}`.  
어시스턴트 호출: `content: [{type:'tool_use', id, name, input}]`.  
툴 결과: user `tool_result` (`tool_use_id`, `is_error`).  
스트림: `content_block_start` → `content_block_delta` (`text_delta` / `input_json_delta` / `thinking_delta`) → `message_delta.stop_reason`.

thinking 블록: `{type:'thinking', thinking, signature}` 또는 `{type:'redacted_thinking', data}` → COMMON `parts` (`opaque: true`는 교차 경로에서 drop).

### Auto mode 서버 분류기 (billing)

Claude Code 2.1.278+의 auto mode는 무과금 서버 분류기를 일반 `/v1/messages` 요청에 붙여 보냅니다. 게이트웨이가 지켜야 하는 것은 세 가지입니다.

- 요청 body의 `safeguards`와 에이전트의 `anthropic-beta` 목록(`auto-mode-classifier-*`, `dangerous-tool-use-*` 등, 허용 목록 없이 전부)이 `api.anthropic.com`까지 가야 합니다.
- 응답의 `safeguard_results`가 SSE `message_delta.delta`(논스트림은 메시지 최상위)로 돌아와야 합니다. 판정은 tool-use id로 묶이므로 id를 바꾸면 안 됩니다.
- 이 조건에서 받은 400(Anthropic 오류 JSON)은 상태와 본문을 그대로 돌려줘야 합니다. Claude Code는 이 오류로 beta를 끌지 판단합니다.

passthrough는 원래 body·헤더·SSE 바이트를 그대로 보존해서 이미 됩니다. COMMON(교차 wire 또는 passthrough 429/5xx 폴백)도 이제 같은 결과를 냅니다. `CommonRequest.anthropicSafeguards`·`anthropicBeta`, `safeguard_results` 이벤트, `claudeBetaHeader`를 씁니다. 결과가 한 번이라도 빠지면 Claude Code는 그 세션을 로컬 분류로 고정합니다.

Claude가 아닌 백엔드(Codex, Grok, Gemini, Z.AI, Cursor, Devin)는 분류기를 실행할 수 없으므로 `safeguard_results`를 만들어 내지 않습니다. 그런 모델을 쓰는 세션에서 `/status`의 **Auto mode server**는 `Disabled`가 정상입니다.

자세한 내용은 `docs/plans/auto-mode-classifier-billing.md`, <https://code.claude.com/docs/en/auto-mode-classifier-billing>, <https://code.claude.com/docs/en/llm-gateway-protocol>를 참고하세요.

## COMMON / passthrough

- 패밀리 `messages`. claude→claude는 passthrough (auth + model만 교체, thinking/이미지/native tool 보존).
- 교차 시 `sourceFamily !== 'messages'`이면 `thinking: {type:'disabled'}`.
- native kinds: `web_search` → `web_search_20250305`, `anthropic_builtin` → raw replay. 모르는 builtin은 drop (가짜 function 금지).

## Models

`GET https://api.anthropic.com/v1/models` (같은 OAuth 헤더). 기본값: `claude-opus-4-8`, `claude-sonnet-4-6`, `claude-haiku-4-5-20251001`. 오버라이드 `ASX_CLAUDE_MODELS`.

## 파일

- `src/providers/claude-code.ts`
- `src/proxy/adapters/claude.ts`
- `docs/CLAUDE_CREDENTIAL_SECURITY.md` (키체인/홈 해시)
