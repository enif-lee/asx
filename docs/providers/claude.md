# Claude (`claude`, alias `claude-code`)

Frontend + backend. 가장 완전한 제공자: 공식 Messages 와이어, OAuth 구독 추론, usage API, vault npm 설치.

## Claude Code → ASX → Claude: 무엇이 그대로 가나

- **계정 고정 relay**는 경로에 계정이 들어 있다. ASX가 게이트웨이용 인증을 제거하고 해당 계정의 인증을 붙인다. 요청 본문과 응답 스트림은 파이프로 전달한다.
- **여러 계정이나 Auto 항목이 있는 `/model` 피커**에서는 요청을 읽어 선택한 계정과 실제 모델 ID를 먼저 결정한다. Claude 계정으로 가는 Messages·WebSearch·`count_tokens`는 COMMON 변환 없이 native relay를 쓴다. 모델 ID 치환 외에, 다른 제공자에서 합성한 검색 이력 정리나 보조 검색의 `tool_choice` 변경이 필요할 수 있다. 이 경로는 바이트 단위 복사와 같지 않다.
- 추론 경로 확인은 HTTP 상태만으로 하지 않는다. 응답의 `x-asx-transport: native-relay`, 또는 관리자 요청 로그의 `account`, `model`, `transport`, `adjustments`를 함께 본다. `adjustments: []`여도 인증과 모델 ID는 달라질 수 있다. 과거 행에 `transport`가 없으면 경로는 알 수 없다.
- 명시 계정으로 보낸 Claude relay 요청은 403·429를 받아도 다른 계정으로 재전송하지 않는다. 응답 본문과 upstream의 `Retry-After`는 클라이언트에 전달한다. `[auto]` 요청은 예외로, 응답 출력 전 429를 받으면 다음 적격 계정을 시도할 수 있다. **게이트웨이의 재시도**와 이후 **클라이언트가 새로 보내는 요청**은 별개다.

이는 전송 동작에 대한 설명이지 계정 제재 위험이 낮다는 보증이 아니다. ASX가 구독 자격증명을 보관·중계한다는 사실은 native relay에서도 달라지지 않는다. 개인 구독은 공식 Claude Code에서 직접 로그인한다. [Anthropic 자격증명 사용 정책](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)은 제품·서비스 통합에 Claude Console API 키 또는 지원되는 클라우드 제공자를 사용하도록 안내한다.

## 왜 이렇게 구현했나

- Claude Code CLI가 이미 `ANTHROPIC_BASE_URL`을 받는다. 게이트웨이를 그 URL로 주면 **공식 Messages 스키마**를 그대로 쓸 수 있다. 전용 RPC를 만들 이유가 없다.
- 백엔드는 개인 API key가 아니라 **Claude Code OAuth 구독**이다. `claude auth login`이 남기는 `claudeAiOauth`를 Bearer로 보내고 `anthropic-beta: claude-code-20250219,oauth-2025-04-20`를 붙여야 구독 엔드포인트가 연다. 일반 `x-api-key` 경로와 섞지 않는다.
- 교차 와이어에서 extended thinking을 켜면, 에이전트가 Anthropic thinking block + signature를 저장하지 못해 다음 턴에 **hard 400** (`thinking blocks cannot be modified`)이 난다. 그래서 cross-family는 thinking을 끈다. same-family(claude→claude)는 passthrough로 서명 블록을 그대로 파이프한다.
- 기존 passthrough(`withClaudeCodeIdentity`) 및 COMMON(`claudeBackend.buildRequest`)은 system 블록과 일부 헤더를 구성한다. 위의 native relay는 이 함수를 호출하지 않는다.
- Opus 4.7/4.8·Fable 5는 `temperature`/`top_p`/`top_k`를 400으로 거절한다. 백엔드는 이 필드를 보내지 않는다. Fable은 thinking disable도 거부하므로 필드를 생략한다.

## 모델 피커 및 WebSearch

`asx claude`는 계정을 지정하지 않으면 사용 가능한 Claude 계정(활성 계정 우선)을 먼저 고른다.
다른 하네스 제공자는 `-am`으로 노출한다. 모델 인식 `/model`은 `[auto]`를 먼저 나열하고,
그 아래에 `demo3.claude Fable 5.2`처럼 계정별 행을 둔다. 표시 순서와 명시 선택은 별개다.
Opus·Sonnet·Haiku·Fable 슬롯은 내부용이며, 해당 역할의 Auto가 켜져 있으면 그 모델을 우선한다.

별도 WebSearch는 같은 대화에서 선택한 모델과 계정 또는 Auto 풀을 따른다.
[Z.AI](./zai.md#websearch-in-claude-code-and-codex)는 Coding Plan 검색 MCP를 사용한다.
검색을 실행할 수 없는 계정이면 명시적으로 실패하며, 검색을 위해 다른 계정을 고르지 않는다.
[Auto 라우팅](../../ARCHITECTURE.md#auto-routing)은 아래의 Claude 권한 `auto` 모드와 별개다.

## 권한 모드

`asx claude`는 원본 Claude 설정의 `permissions.defaultMode`를 존중하며, 설정이 없을 때만 `acceptEdits`를 사용한다. “Make auto mode your default permission mode?”에 답한 뒤 세션을 종료하면 같은 Claude 설정 홈의 다음 ASX 실행부터 다시 묻지 않는다. Yes는 `auto`, No는 기존 모드를 유지한다. 나중에 ASX에서 기본 모드를 `plan`이나 `default`로 변경할 수 있다. 먼저 열려 있던 두 세션에서 각각 답했다면 먼저 종료해 저장한 답을 쓴다. 응답은 ASX에만 보관하며, 원본 Claude 설정이나 프로젝트 정책을 수정하지 않는다.

## ASX 밖에서 세션 이어가기

같은 작업 디렉터리에서 평소 계정으로 `claude --resume <session-id>` 또는
`claude --continue`를 실행한다. 게이트웨이 전용 모델로 시작했다면 `--model`로
네이티브 계정에서 지원하는 모델을 고른다. ASX는 지정된 `CLAUDE_CONFIG_DIR`을 원본
기록 위치로 사용하며, 이어가려면 세션 기록이 저장되어 있어야 한다.

## Credential / login

| | |
|---|---|
| 소스 | **vault-only**: 컨테이너 `/home/<u>/.claude/.credentials.json` (fallback `.claude.json`). host Keychain/파일은 읽지 않음 |
| 저장 형태 | `{ claudeAiOauth: { accessToken, refreshToken, expiresAt, rateLimitTier, subscriptionType } }` |
| 대안 | `asx login claude --long-lived` → `{ type: 'claude-code-oauth-token', token }` |
| 로그인 | `claude auth login` |
| Refresh | `POST https://platform.claude.com/v1/oauth/token` (refresh_token grant, Claude Code client_id). 회전된 credential은 vault에만 기록 |
| Usage | `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1` (`User-Agent: claude-cli/...`) → `5h`/`7d`, 모델별 주간 한도, Extra 지출(있을 때), `cedar_ember.grants` 리셋 쿠폰 잔여 수량·만료 시각 |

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
- Injection: scratch `CLAUDE_CONFIG_DIR`. 세션/훅/플러그인/스킬은 원본 Claude 홈과 공유하고 `settings.json`은 복제한다. `.credentials.json`에는 게이트웨이용 토큰만 넣는다. 계정 고정 relay는 `CLAUDE_CODE_OAUTH_TOKEN`, 모델 인식 경로는 `ANTHROPIC_AUTH_TOKEN`을 사용하고 `ANTHROPIC_API_KEY`는 제거한다.
- `count_tokens`: same-family면 upstream `/v1/messages/count_tokens`로 전달

**Backend adapter 예시** (아래 헤더는 native relay의 헤더 계약이 아니다)

```text
POST https://api.anthropic.com/v1/messages?beta=true
Authorization: Bearer <oauth accessToken>
anthropic-version: 2023-06-01
anthropic-beta: claude-code-20250219,oauth-2025-04-20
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

Claude로 전달하는 native relay/passthrough는 이 필드를 보존합니다. Claude를 대상으로 COMMON을 사용할 때도 이 필드를 전달합니다. `CommonRequest.anthropicSafeguards`·`anthropicBeta`, `safeguard_results` 이벤트, `claudeBetaHeader`를 씁니다. 결과가 한 번이라도 빠지면 Claude Code는 그 세션을 로컬 분류로 고정합니다.

Claude가 아닌 백엔드(Codex, Grok, Gemini, Z.AI, Cursor, Devin)는 분류기를 실행할 수 없으므로 `safeguard_results`를 만들어 내지 않습니다. 그런 모델을 쓰는 세션에서 `/status`의 **Auto mode server**는 `Disabled`가 정상입니다.

자세한 내용은 `docs/plans/auto-mode-classifier-billing.md`, <https://code.claude.com/docs/en/auto-mode-classifier-billing>, <https://code.claude.com/docs/en/llm-gateway-protocol>를 참고하세요.

## COMMON / passthrough

- 패밀리 `messages`. 관리되는 Claude Code → Claude는 위의 native relay 경로를 쓴다. 일반 Messages 요청에는 같은 와이어 passthrough를 사용할 수 있다.
- 교차 시 `sourceFamily !== 'messages'`이면 `thinking: {type:'disabled'}`.
- native kinds: `web_search` → `web_search_20250305`, `anthropic_builtin` → raw replay. 모르는 builtin은 drop (가짜 function 금지).

## Models

`GET https://api.anthropic.com/v1/models` (같은 OAuth 헤더). 기본값: `claude-opus-4-8`, `claude-sonnet-4-6`, `claude-haiku-4-5-20251001`. 오버라이드 `ASX_CLAUDE_MODELS`.

## 파일

- `src/providers/claude-code.ts`
- `src/proxy/adapters/claude.ts`
- `docs/CLAUDE_CREDENTIAL_SECURITY.md` (vault 저장 및 런치 인증)
