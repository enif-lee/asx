# Provider docs

각 백엔드/프론트엔드 제공자의 **현재 구현**, **왜 그 모양인지**, **역분석한 API 표면**을 한 파일에 모은다.

| 문서 | 내용 |
|---|---|
| [`PROVIDER_MATRIX.md`](../PROVIDER_MATRIX.md) | 기능 한 줄 + 게이트웨이 엔드포인트 |
| [`PROXY_PROTOCOL.md`](../PROXY_PROTOCOL.md) | same-schema / COMMON 표준 |
| [`ADDING_AGENT_OR_PROVIDER.md`](../ADDING_AGENT_OR_PROVIDER.md) | 새 제공자 체크리스트 |
| [`MATRIX_LIVE_REPORT.md`](../MATRIX_LIVE_REPORT.md) | harness × backend 라이브 66/66 |
| [`CURSOR_DEVIN_FRONTEND_DESIGN.md`](../CURSOR_DEVIN_FRONTEND_DESIGN.md) | `asx cursor` / `asx devin` 설계 + 착륙 상태 |
| [`CLAUDE_CREDENTIAL_SECURITY.md`](../CLAUDE_CREDENTIAL_SECURITY.md) | Claude vault-only 저장 |

| ID | 문서 | Frontend | Backend | Vault login |
|---|---|---|---|---|
| `claude` | [claude.md](./claude.md) | Messages | Messages (OAuth) | `claude auth login` |
| `codex` | [codex.md](./codex.md) | Responses | ChatGPT Codex Responses | `codex login --device-auth` |
| `grok` | [grok.md](./grok.md) | Chat Completions | cli-chat-proxy 또는 api.x.ai | `grok login` |
| `zai` | [zai.md](./zai.md) | — | Z.AI coding PaaS | API key only |
| `agy` | [agy.md](./agy.md) | generateContent | OAuth: Code Assist `v1internal` · API key: `generativelanguage` | bare `agy` (TUI 로그인 선택) |
| `cursor` | [cursor.md](./cursor.md) | `agent-local` → 기존 wire | AgentService/Run (HTTP/2) | `cursor-agent login` |
| `devin` | [devin.md](./devin.md) | Connect-RPC `/exa.*` | GetChatMessage `connect+proto` | `devin auth login` |
| `pi` | [pi.md](./pi.md) | Chat Completions (grok 재사용) | — | TUI `/login` 후 capture |

ASX는 제공자 쌍별 converter를 만들지 않는다. 어댑터는 **자기 와이어 ↔ COMMON**만 알고, 같은 와이어 패밀리는 passthrough다.
