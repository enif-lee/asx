# Provider docs

각 백엔드/프론트엔드 제공자의 **현재 구현**, **왜 그 모양인지**, **역분석한 API 표면**을 한 파일에 모은다. 기능 한 줄 요약은 [`PROVIDER_MATRIX.md`](../PROVIDER_MATRIX.md), 와이어 표준은 [`PROXY_PROTOCOL.md`](../PROXY_PROTOCOL.md), 새 제공자 추가는 [`ADDING_AGENT_OR_PROVIDER.md`](../ADDING_AGENT_OR_PROVIDER.md).

| ID | 문서 | Frontend | Backend | Vault login |
|---|---|---|---|---|
| `claude` | [claude.md](./claude.md) | Messages | Messages (OAuth) | `claude auth login` |
| `codex` | [codex.md](./codex.md) | Responses | ChatGPT Codex Responses | `codex login --device-auth` |
| `grok` | [grok.md](./grok.md) | Chat Completions | cli-chat-proxy 또는 api.x.ai | `grok login` |
| `zai` | [zai.md](./zai.md) | — | Z.AI coding PaaS | API key only |
| `agy` | [agy.md](./agy.md) | generateContent | Gemini generateContent | `agy auth login` |
| `cursor` | [cursor.md](./cursor.md) | `agent-local` → 기존 wire | AgentService/Run (HTTP/2) | `cursor-agent login` |
| `devin` | [devin.md](./devin.md) | Connect-RPC `/exa.*` | GetChatMessage JSON | `devin auth login` |
| `pi` | [pi.md](./pi.md) | Chat Completions (grok 재사용) | — | TUI `/login` 후 capture |

ASX는 제공자 쌍별 converter를 만들지 않는다. 어댑터는 **자기 와이어 ↔ COMMON**만 알고, 같은 와이어 패밀리는 passthrough다.
