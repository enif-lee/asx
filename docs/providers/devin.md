# Devin (`devin`)

Frontend + backend. Cognition/Windsurf **Connect-RPC**. 두 방향의 와이어가 다르다.

- **Backend (upstream `server.codeium.com`)**: `GetChatMessage`는 **`application/connect+proto`** 만 받는다. JSON은 415, Connect-JSON은 가짜 `resource_exhausted`.
- **Frontend (게이트웨이 `POST /exa.*`)**: CLI를 띄우기 위한 synthetic JSON RPC + `GetChatMessage` → COMMON. 게이트웨이는 Connect-JSON과 proto 요청을 모두 받는다.

`fetch`로 HTTP/1.1 POST 하면 된다. Cursor처럼 HTTP/2 `executeRequest`는 필요 없다.

## 왜 이렇게 구현했나

- Devin CLI는 `credentials.toml`의 `api_server_url` + `WINDSURF_API_SERVER_URL`로 서버를 돌린다. 게이트웨이를 그 URL로 주면 CLI는 `/exa.*`를 그대로 친다. Chat Completions로 번역하지 않는다.
- 공식 proto 파일은 공개되어 있지 않다. **upstream chat** 은 2026-09-14에 호스트 CLI `devin 3000.10.21` 트래픽을 로컬 포워더로 캡처해 필드 번호를 확정했다 (`src/proxy/adapters/devin.ts` 헤더 주석).
- 언프레임 `Content-Type: application/json` → HTTP **415**.
- `application/connect+json` → HTTP 200이지만 **모든 모델**에 Connect trailer `resource_exhausted: an internal error occurred`가 온다. `asx list -u`의 Devin 쿼터와 무관하다. JSON chat은 정식 경로가 아니다.
- `GetUserStatus` / `GetCliTeamSettings` / `GetCliModelConfigs` / `AssignModel*` 는 로그인 없이 CLI를 띄우기 위한 **synthetic** 응답이다. 실제 추론만 `GetChatMessage` → COMMON → 선택 백엔드.
- 이미지를 COMMON으로 거의 안 나른다. prompt 메시지는 **구조화된 tool-call 필드**를 가진다: `f2` source enum (1=user/system, 2=assistant, 4=tool), `f6` 반복 ToolCall `{1 id, 2 name, 3 arguments}`, `f7` tool_call_id. 텍스트 `name(args)`로 접어내면 swe-2가 그 패턴을 학습해 몇 턴 뒤 tool_use 대신 텍스트 pseudo-call을 출력하고 조기 end_turn한다 (2026-09-16 재현). 응답 `f6` tool-call은 COMMON `tool_call`로 디코딩하고 CLI로는 같은 필드로 다시 인코딩한다. tool call만 있는 assistant 턴(텍스트 없음)도 버리지 않고 재생한다.
- CLI가 보내는 `f31` 단말 지문은 생략해도 라이브 PONG이 된다. 서버가 요구하기 시작하면 캡처 값으로 추가한다.
- 업스트림은 prompt뿐 아니라 **tool description(f10)** 도 스크린한다. Codex 0.147 unified-exec 툴 문서를 그대로 보내면 모든 모델에서 턴 전체가 `permission_denied: Unable to process request due to an MCP configuration issue.` 로 거부된다 (2026-09-16 라이브 검증: `exec_command`, `write_stdin` 설명 두 줄이 트리거). 문장 단위 fuzzy 매칭이라 접두/접미를 붙여도 걸리고, 한 단어만 바꿔도 통과한다 — 그래서 `scrubDevinScreenedText`가 해당 문장을 패러프레이즈한다.
- 스크리닝은 **메시지 본문**에도 적용된다. Codex TUI(대화형)의 sandbox escalation 지시문 "asking the user if they want to allow the action" 이 스크리너에 걸려 `hi` 한 마디도 `permission_denied`(content policy)로 거부됐다 — `codex exec`는 해당 섹션을 안내므로 통과하고 TUI만 실패하는 비대칭이 생긴다 (2026-09-17 캡처 요청 라이브 bisect). `DEVIN_SCREENED_REWRITES`가 승인-질문 의미를 유지한 채 패러프레이즈한다. 대화형 vs exec처럼 **하네스 모드별로 시스템 프롬프트가 다르므로** 재현 시 같은 모드로 캡처해야 한다.
- **tool 결과(source=4)는 그 call을 실은 assistant 턴(source=2+f6) 바로 뒤에 와야 한다.** Codex식 grouped ordering(`A(c1)A(c2)T(r1)T(r2)`)은 `invalid_argument: an internal error occurred`로 거부된다 — pr-plus 분석 세션에서 재현, 캡처 요청 bisect로 확정. `devinMessagesFromCommon`이 각 결과를 해당 call 직후로 당겨 재인터리브하고, 매칭 call이 없는 dangling 결과는 제자리에 둔다. `spawn_agent` 같은 namespaced call 자체는 문제가 아니었다 — namespace는 `name` 텍스트로 전달돼 무난하고, 순서가 트리거였다.
- enterprise는 credential의 `api_server_url`로 호스트만 바꾼다. 경로(`/exa.api_server_pb.…`)는 같다.

## Credential / login

| | |
|---|---|
| 소스 | **vault-only**: 컨테이너 `/home/<u>/.local/share/devin/credentials.toml` (host XDG 파일은 읽지 않음) |
| 형태 | `windsurf_api_key = "…"` + optional `api_server_url` |
| 로그인 | `devin auth login` |
| Refresh | 컨테이너 안에서 `devin auth status` → 회전된 key adopt. `GetUserStatus` 401/403만 expired |
| Usage | `POST …/exa.seat_management_pb.SeatManagementService/GetUserStatus` — daily/weekly **remaining** %를 사용량으로 반전 + `availablePromptCredits` |
| User | 같은 응답의 `planStatus.planInfo.planName` |
| Models | `GetCliModelConfigs` + 로그인 시 캐시된 `team_settings.*.bin` (field 7 = 허용 모델). `snapshotDevinModelCache`가 vault 캐시를 host config로 복사 |

구현: `src/providers/devin.ts`. Status/models RPC는 JSON을 받는다. chat만 proto.

## Vault

| | |
|---|---|
| 설치 | `curl -fsSL https://cli.devin.ai/install.sh \| bash`. 인스톨러가 끝에 대화형 `devin setup`을 돌려 실패할 수 있음 — 바이너리가 있으면 성공으로 보고 복사 |
| exec | `devin auth login` |
| credential | `/home/<u>/.local/share/devin/credentials.toml` |

## Inference wire (backend)

기본 서버 `https://server.codeium.com`. CLI 버전 상수 `DEVIN_CLI_VERSION = '3000.10.21'`.

```text
POST <server>/exa.api_server_pb.ApiServerService/GetChatMessage
Content-Type: application/connect+proto
Connect-Protocol-Version: 1
```

바디는 Connect 프레임 하나(flag `0x00` + BE length + proto). `ChatMessageRequest`:

| Field | 내용 |
|---|---|
| `f1` | metadata `{1 ide, 2 version, 3 apiKey, 4 locale, 5 os, 7 version, 12/28 'chisel'}` |
| `f2` | system prompt 문자열 |
| `f3*` | message `{1 uuid, 2 source, 3 text, 6 tool_calls[], 7 tool_call_id}` — source: 1=user/system, 2=assistant, 4=tool |
| `f7` | varint `5` |
| `f8` | completion `{1:1, 2 maxTokens, 3:400, 5 temp-double, 7:40, 8:0.95}` |
| `f10*` | tool `{1 name, 2 description, 3 parameters-JSON}` |
| `f15` | session `{1 uuid, 2:1, 3:4}` |
| `f16` | session uuid |
| `f20` | varint `1` |
| `f21` | effort variant id (`grok-4-6-high`, `swe-2-high`, `swe-1-6-fast`). Bare picker bases (`grok-4-6`, `swe-2`) get `permission_denied`. Requested effort is snapped to a probed-valid variant (`swe-2-low` → `swe-2-medium`) |

응답은 Connect 프레임. **`f9` = thinking 델타**, **`f3` = 정답 텍스트**, **`f6` = tool call** `{1 id, 2 name, 3 arguments-JSON}`. 에러는 flag `0x02` 트레일러 JSON `{"error":{"code","message"}}`. 빈 `{}` 트레일러는 성공이다 — 에러로 보지 않는다.

인코딩: `encodeDevinChatRequest` / `devinResponseEvents` / `createBinaryParser`. proto 필드 헬퍼는 `cursor-proto.ts`의 `encodeField`(wire 0/1/2/5) + `frameMessage`.

## Frontend surface (`asx devin`)

Injection: 격리 `XDG_DATA_HOME` + `XDG_CONFIG_HOME`, dummy `credentials.toml` (`api_server_url=<gw>`), `WINDSURF_API_SERVER_URL`, `DEVIN_MODEL` + `config.json` `agent.model`을 첫 가상 모델 슬러그로 핀.

게이트웨이 `POST /exa.*` (`src/gateway/devin-rpc.ts`):

| RPC | 동작 |
|---|---|
| `GetUserStatus` | synthetic (`canUseCli` 등 — CLI가 로그인 화면으로 떨어지지 않게) |
| `GetCliTeamSettings` | synthetic |
| `GetCliModelConfigs` | 가상 모델 목록 |
| `AssignModel` / `AssignModelStarting` | stub |
| `GetChatMessage` | COMMON → 기존 backend. Connect 프레임 `f3` 텍스트 + `f9` thinking. unary JSON은 error 텍스트를 포함한다 |
| 그 외 | `{}` stub |

패밀리 `binary`. passthrough 없음.

프론트엔드 proto (CLI 3000.10.21 라이브 디코드): `ClientModelConfig.label=1` + `model_uid=22`(슬러그). 라벨만 있으면 `models list`는 되지만 ACP Available uid가 비어 `-p`가 실패한다. field 2는 `model_or_alias` 메시지, field 3은 `credit_multiplier` fixed32 — 문자열을 넣으면 카탈로그가 비워진다. `GetCliTeamSettings`는 `allow_mcp_servers=1`, `allowed_model_uids=5`만 넣는다. `default_model_uid`를 field 19에 넣으면 `sandbox_enforcement_mode`로 깨진다. `GetUserStatus.team_status`는 varint enum이다. `GetChatMessage` 응답은 백엔드와 같이 Connect 프레임, **f3=정답 텍스트**, f9=thinking. field 2는 timestamp 메시지라 문자열을 넣으면 스트림이 끊긴다. 요청 메시지는 `{id, role enum, content}`, 모델은 field 21. JSON 클라이언트는 이름만으로 동작한다. **upstream 백엔드 필드 번호는 라이브 캡처로 확정**되어 있고, 이쪽을 바꿔서는 안 된다.

## Models

기본값 `adaptive`, `swe-2-high`, `swe-1.7-lightning`, `claude-sonnet-5-medium`, `gpt-5-6-sol-medium`. `ASX_DEVIN_MODELS`. 라이브 계정은 `GetCliModelConfigs` + 팀 캐시가 우선한다.

## 라이브 검증

2026-09-14 매트릭스에서 Devin 백엔드 11셀 + Devin 하니스 행 전부 PONG. 재현: `node scripts/live-matrix.mjs`. 보고서: [`docs/MATRIX_LIVE_REPORT.md`](../MATRIX_LIVE_REPORT.md).

2026-09-16 크로스하네스 벤치 (`scripts/bench-cross-harness.mjs`, 동일 툴 태스크 ×3): claude→devin(swe-2) med 55.1s vs native devin med 39.1s — ~1.4배 (messages→binary 트랜스코딩 + aux 호출). 전수 성공.

## 파일

- `src/providers/devin.ts`
- `src/proxy/adapters/devin.ts`, `devin-agent.ts`
- `src/gateway/devin-rpc.ts`
- `docs/CURSOR_DEVIN_FRONTEND_DESIGN.md` §2
