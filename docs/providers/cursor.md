# Cursor (`cursor`, alias `cursor-agent`)

역할이 둘로 갈린다.

1. **Backend** — Cursor 구독으로 다른 하네스가 추론 (`cursorBackend`, experimental)
2. **Frontend** — 호스트에서 Cursor CLI UX (`asx cursor` → `agent-local`, 기존 grok/claude wire)

호스트 피커는 기본으로 Cursor와 backend-only 제공자를 표시하고, `-am`으로 다른 제공자를 포함한다. `[auto]` 항목은 `AGENT_LOCAL_MODELS`에서 먼저 제공되며 명시 계정 선택과 별개다.

Vault login은 항상 공식 **`cursor-agent`** (`cursor.com/install`). `agent-local`을 vault에 넣지 않는다.

## 왜 이렇게 구현했나

### Backend를 AgentService/Run으로 한 이유

- Cursor 구독 추론은 Chat Completions가 아니다. CLI/IDE가 치는 것은 Connect-RPC **`agent.v1.AgentService/Run`** (HTTP/2 bidi, gzip protobuf, Jyh checksum).
- `fetch`는 이 서버에서 요구하는 HTTP/2를 못 말해서 `executeRequest` → `http2` 세션 (`executeH2Post`).
- 서버 세션은 encrypted state blob으로 stateful이다. 게이트웨이는 blob을 저장하지 않는다. 매 턴 **새 conversation + 전체 transcript inline** (stateless). 모델은 히스토리를 보지만 Cursor 서버 상태는 재사용하지 않는다.
- 에이전트 툴은 Cursor native tool이 아니라 **MCP tool def/call**로 실어 보낸다. 게이트웨이가 실행할 수 있는 형태만 왕복한다.
- 모델/effort는 CLI와 같이 `RequestedModel { model_id, parameters[{id,value}] }`. `--model 'base[effort=high]'` 브라켓과 legacy suffix(`base-high`)를 파라미터로 정규화한다.
- 스키마는 `cursor-agent` 번들 + 라이브 캡처. field number는 추정 아님 (`cursor-proto.ts` 헤더). 다만 Cursor가 스키마를 바꾸면 깨진다 → experimental.

### 제약 / 라이프사이클 (2026-09 벤치에서 확정)

- **effort 게이팅**: 카탈로그 variant는 `base-effort`와 `base[effort=x]` 두 표기를 쓴다 — 둘 다 파싱해 모델별 수용 effort를 수집한다. picker choices가 `efforts`를 싣고, `resolveCursorModel`은 미지원 effort를 근사값으로 스냅한다 (grok-4.6 `max`/`ultra` → `xhigh`). verbatim 통과시키면 업스트림이 조용히 다른 레인으로 보낸다.
- **exec op → 하네스 툴**: `ExecServerMessage`의 네이티브 op(2/14 shell, 7 read, 3 write, 4 delete, 5 grep, 8 ls, 20 fetch; 19/55는 span/hook 메타)는 하네스가 선언한 툴 호출로 바꿔 downstream에 보내고, 결과를 op의 typed `*_result` success/failure + `stream_close`로 답한다. `mcp_state`는 선언 툴 목록으로 답한다. 바인딩이 없는 op만 typed `rejected`/`error`로 거절하고 run당 6회 cap. 규칙 전체는 [NATIVE_TOOLS.md](../NATIVE_TOOLS.md).
- **run 정리**: stall 180s / max-turn 600s / tool-wait 1800s. 클라이언트 단절 시 `abortRequest`가 pending-call 대기 run을 즉시 close (과거엔 watchdog까지 잔류해 520s outlier 관측). reader 없는 run의 프레임 큐는 8MB cap.
- **서버사이드 툴 부재**: cursor 백엔드는 요청의 `web_search`(codex/grok 서버사이드 툴)를 실행할 수 없다. 과거에는 MCP 툴로 노출돼 run이 handshake 후 간헐 stall했다. 이제 `crossWireTools`가 function 형태 없는 builtin을 빼므로 codex `web_search`/`tool_search`는 보내지 않는다. Grok 하네스의 클라이언트 함수는 이와 별개다. 그 함수가 별도 서버 검색을 요청할 때 선택된 계정이 Cursor라면 게이트웨이가 HTTP 400을 반환한다 (grok.md 참조).
- 벤치(동일 편집 태스크): codex→cursor ~26s med vs cursor-agent native ~68s med — ASX 경유가 더 빠르다 (codex 하네스 루프가 얕음).

### Frontend를 stock `cursor-agent`로 안 한 이유

- stock 바이너리는 `--base-url`을 거부한다 (`Error: --base-url can only be used with agent-cli-local`). `localAgentRuntime`이 없는 빌드.
- `--agent-endpoint`는 inference가 아니라 **stateful agent orchestration** bidi RPC다. 서버 전체를 구현해야 해서 shim이 아니다. 보류.
- **`agent-local`** (Cursor Agent Local / Private Inference)만 커스텀 OpenAI/Anthropic endpoint를 공식 지원한다. 그래서 frontend는 그 바이너리 + 기존 `/v1/chat/completions` 또는 `/v1/messages`에 붙인다. Cursor backend RPC와는 반대 방향이다.

`konsumer/cursor-agent-acp`는 stock `cursor-agent` ACP 래퍼라 custom base-url과 무관하다. BYOK 관례는 `fat-huhu/cursor-local-acp` (`AGENT_LOCAL_COMMAND`, `CURSOR_LOCAL_AGENT_BASE_URL`).

## Credential / login (backend·vault)

| | |
|---|---|
| 소스 | **vault-only**: 컨테이너 `/home/<u>/.config/cursor/auth.json` (host IDE/파일은 읽지 않음) |
| 형태 | WorkOS JWT `{ accessToken, refreshToken?, email?, userId? }` |
| 로그인 | `cursor-agent login` |
| Vault env | `AGENT_CLI_CREDENTIAL_STORE=file`, `NO_OPEN_BROWSER=1` (컨테이너에 키체인/브라우저 없음) |
| Headless | `CURSOR_SESSION_TOKEN` 쿠키 붙여넣기 |
| Usage | `GET https://cursor.com/api/usage-summary` — 쿠키 `WorkosCursorSessionToken=<uid>%3A%3A<jwt>` → total/auto/api % |
| Models | `POST https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels` (`application/proto`, Connect-JSON fallback). `supportsAgent`만 picker |
| Refresh | `POST <endpoint>/auth/exchange_user_api_key` (vault에 저장된 apiKey 보유 시) |

구현: `src/providers/cursor.ts`.

## Vault vs host install

| | Vault (`asx login cursor`) | Host (`asx cursor`) |
|---|---|---|
| 바이너리 | `cursor-agent` | `agent-local` / `cursor-agent-local` |
| 설치 | `https://cursor.com/install` | `https://cursor.com/internal-local-install?{darwin\|linux\|win32}=true&channel=prod` |
| 패키지 | `agent-cli-package.tar.gz` | `agent-cli-local-package.tar.gz` |
| 홈 | `~/.local/share/cursor-agent` | `~/.local/share/cursor-agent-local` |
| credential | `/home/<u>/.config/cursor/auth.json` (fallback `~/.cursor/auth.json`) | dummy / authless — 추론은 gateway backend |

부트스트랩 URL 경로는 버전이 아니다. Vercel이 `max-age=0`으로 스크립트를 만들고 본문 `VERSION=` / `URL_PREFIX=`만 최신 `channel=prod|lab` 빌드로 바꾼다. CDN은 `https://downloads.cursor.com/lab/{YYYY.MM.DD-<sha>}/{os}/{arch}/…`. `/lab/`는 채널이 아니라 CLI 아티팩트 네임스페이스.

`/internal-local-install-<slug>`는 같은 스크립트의 별칭. asx는 슬러그 없는 경로만 쓴다. 설치 이후 업데이트는 bootstrap URL이 아니라 `agent-local update` → `getCliDownloadUrl({channel: 'agent-cli-local-prod'})` (`AGENT_CLI_UPDATE_CHECK_URL`로 오버라이드 가능).

해석 순서: `ASX_CURSOR_AGENT_LOCAL` → `AGENT_LOCAL_COMMAND` → PATH → `~/.local/bin` → Private Inference.app → 없으면 installer.

## Backend wire (RE)

```text
POST https://agentn.global.api5.cursor.sh/agent.v1.AgentService/Run
HTTP/2, Connect bidi-stream, gzip protobuf + Jyh checksum
```

```text
AgentClientMessage { 1: run_request }
AgentRunRequest {
  1 conversation_state, 2 action, 3 model_details, 4 mcp_tools,
  5 conversation_id, 8 custom_system_prompt, 9 requested_model,
  13 harness, 16 conversation_group_id, 25 run_id, 26 agent_session_id
}
RequestedModel { 1 model_id, 3 parameters[] {1 id, 2 value}, 8 is_variant }
```

응답 스트림은 `CursorRunParser`가 COMMON `text` / `tool_call` / `done`으로 푼다. 패밀리 `binary` — **passthrough 없음**, 항상 COMMON(+ `executeRequest`).

## Frontend wire

`agent-local --authless` + `CURSOR_LOCAL_AGENT_BASE_URL=<gw>/v1`.  
OpenAI-compatible 또는 Anthropic Messages. 게이트웨이 기존 경로 재사용. Cursor `AgentService`를 frontend로 구현하지 않음.

Injection: scratch `CURSOR_CONFIG_DIR`. chats/projects/skills는 `~/.cursor` 심링크. `cli-config.json`은 복제 후 가상 model id 덮어씀. `CURSOR_ENABLE_AUTHLESS=1`, dummy API key, `AGENT_LOCAL_MODELS`. `--model`이 없으면 launch가 첫 가상 id를 넣는다.

**주의 — devin 백엔드로 보낼 때**: cursor의 시스템 프롬프트와 tool 파라미터 스키마에 devin content screener 트리거가 다수 있다(`Cursor workspace root`, colon-before-tool-calls 문장, `block_until_ms` 설명 등). headless/headed 툴셋은 동일하고 둘 다 걸렸다 — `DEVIN_SCREENED_REWRITES`가 패러프레이즈로 처리. 목록과 bisect 방법은 [`devin.md`](./devin.md) Content screener 절 참조.

## 파일

- `src/providers/cursor.ts`
- `src/proxy/adapters/cursor.ts`, `cursor-proto.ts`
- `src/gateway/launch.ts` (resolve + host install)
- `docs/CURSOR_DEVIN_FRONTEND_DESIGN.md` §1.2
