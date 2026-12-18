# Provider docs (v1 기록)

아래 자료는 이전 게이트웨이와 Vault 기반 구현을 다룬다. v2의 지원 대상과 명령은
[README](../../README.md), 프로필 격리와 계정 선택 방식은 [아키텍처](../../ARCHITECTURE.md)를 참고한다.

| 문서 | 내용 |
|---|---|
| [`PROVIDER_MATRIX.md`](../PROVIDER_MATRIX.md) | 기능 한 줄 + 게이트웨이 엔드포인트 |
| [`PROXY_PROTOCOL.md`](../PROXY_PROTOCOL.md) | native relay / passthrough / COMMON |
| [`ADDING_AGENT_OR_PROVIDER.md`](../ADDING_AGENT_OR_PROVIDER.md) | 새 제공자 체크리스트 |
| [`MATRIX_LIVE_REPORT.md`](../MATRIX_LIVE_REPORT.md) | 2026-09 실측 기준선(harness × backend 66/66) |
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
