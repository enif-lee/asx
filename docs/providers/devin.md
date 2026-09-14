# Devin (`devin`)

Frontend + backend. Cognition/Windsurf **Connect-RPC JSON** (`server.codeium.com` / `exa.*`). Cursor와 달리 HTTP/1.1+JSON이라 `fetch`로 충분하다.

## 왜 이렇게 구현했나

- Devin CLI는 `credentials.toml`의 `api_server_url` + `WINDSURF_API_SERVER_URL`로 서버를 돌린다. 게이트웨이를 그 URL로 주면 CLI는 자기 proto-JSON을 보낸다. Chat Completions로 번역하지 않는다.
- 공식 proto 파일은 공개되어 있지 않다. 백엔드 요청은 **proto-JSON 필드 이름**으로 맞춘다 (`messages[]`, `ChatToolDefinition`, `metadata.apiKey`). 알려지지 않은 필드는 서버가 drop한다. OpenAI tool wrapper나 단일 `prompt` 문자열로 보내면 무시되거나 실패한다.
- Frontend `/exa.*`의 **proto field number**는 CLI 필드명 순서 best-effort다. 라이브 캡처로 아직 확정하지 않았다. JSON 클라이언트는 이름만으로 동작하고, 바이너리 proto 클라이언트는 번호가 틀리면 깨진다.
- `GetUserStatus` / `GetCliTeamSettings` / `GetCliModelConfigs`는 로그인 없이 CLI를 띄우기 위한 **synthetic** 응답이다. 실제 추론만 `GetChatMessage` → COMMON → 선택 백엔드.
- 이미지를 COMMON으로 거의 안 나른다. 메시지는 평탄 `role`+`content`. 어시스턴트 tool call은 텍스트에 `name(args)`로 접어 넣는다 — Devin 서버가 멀티모달/구조화 tool history를 공식 문서화하지 않았기 때문.
- enterprise는 credential의 `api_server_url`로 호스트만 바꾼다. 경로(`/exa.api_server_pb.…`)는 같다.

## Credential / login

| | |
|---|---|
| 소스 | **vault-only**: 컨테이너 `/home/<u>/.local/share/devin/credentials.toml` (host XDG 파일은 읽지 않음) |
| 형태 | `windsurf_api_key = "…"` + optional `api_server_url` |
| 로그인 | `devin auth login` |
| Refresh | 컨테이너 안에서 `devin auth status` → 회전된 key adopt. `GetUserStatus` 401/403만 expired |
| Usage | `POST …/exa.seat_management_pb.SeatManagementService/GetUserStatus` — daily/weekly **remaining** %를 사용량으로 반전 + `availablePromptCredits` |
| User | 같은 응답의 `email`, `name`, `planStatus.planInfo.planName` |
| Models | `GetCliModelConfigs` + 로그인 시 캐시된 `team_settings.*.bin` (field 7 = 허용 모델). `snapshotDevinModelCache`가 vault 캐시를 host config로 복사 |

구현: `src/providers/devin.ts`.

## Vault

| | |
|---|---|
| 설치 | `curl -fsSL https://cli.devin.ai/install.sh \| bash`. 인스톨러가 끝에 대화형 `devin setup`을 돌려 실패할 수 있음 — 바이너리가 있으면 성공으로 보고 복사 |
| exec | `devin auth login` |
| credential | `/home/<u>/.local/share/devin/credentials.toml` |

## Inference wire

기본 서버 `https://server.codeium.com`.

```text
POST <server>/exa.api_server_pb.ApiServerService/GetChatMessage
Content-Type: application/json
```

```json
{
  "metadata": { "apiKey": "<windsurf_api_key>", "ide": "…", "extension": "…" },
  "messages": [{ "role": "user", "content": "…" }],
  "modelOrAlias": { "model": "swe-1.7-lightning" },
  "completionConfig": { "maxTokens": 8192, "temperature": 0.2, "effort": "medium" },
  "tools": [{ "name": "…", "description": "…", "parameters": {} }]
}
```

스트림은 Connect envelope. 텍스트는 `text` / `content` / `delta` / `result`를 재귀적으로 긁어 COMMON `text`로 만든다.

## Frontend surface (`asx devin`)

Injection: 격리 `XDG_DATA_HOME`, dummy `credentials.toml` (`api_server_url=<gw>`), `WINDSURF_API_SERVER_URL`.

게이트웨이 `POST /exa.*` (`src/gateway/devin-rpc.ts`):

| RPC | 동작 |
|---|---|
| `GetUserStatus` | synthetic (CLI가 로그인 화면으로 떨어지지 않게) |
| `GetCliTeamSettings` | synthetic |
| `GetCliModelConfigs` | 가상 모델 목록 |
| `GetChatMessage` | COMMON → 기존 backend |
| 그 외 | `{}` stub |

패밀리 `binary`. passthrough 없음.

## Models

기본값 `adaptive`, `swe-2-high`, `swe-1.7-lightning`, `claude-sonnet-5-medium`, `gpt-5-6-sol-medium`. `ASX_DEVIN_MODELS`.

## 파일

- `src/providers/devin.ts`
- `src/proxy/adapters/devin.ts`, `devin-agent.ts`
- `src/gateway/devin-rpc.ts`
- `docs/CURSOR_DEVIN_FRONTEND_DESIGN.md` §2
