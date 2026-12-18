# Adding an Agent or Provider

새 제공자·하네스를 넣을 때 이 체크리스트를 따른다. 이미 있는 제공자의 API/이유 설명은 [`docs/providers/`](./providers/README.md). 와이어 표준의 배경은 [`PROXY_PROTOCOL.md`](./PROXY_PROTOCOL.md). 타입 소스는 `src/proxy/types.ts`.

ASX는 세 층을 나눈다.

```mermaid
flowchart LR
  Profile["Profile / vault credential"]
  Agent["Host native CLI"]
  Backend["Upstream API"]
  Proxy["Gateway proxy"]

  Profile --> Backend
  Agent -- "same wire family" --> Proxy
  Proxy -- "passthrough or COMMON" --> Backend
```

제공자 쌍별 converter를 만들지 않는다. 어댑터는 **자기 와이어 ↔ COMMON**만 안다.

---

## First decision

| Shape | Example | Required work |
|---|---|---|
| Credential only | 키만 받고 추론은 안 함 | `ProviderAdapter` |
| Backend only | ZAI | provider + `BackendAdapter` + models + vault api-token |
| Native agent only | Pi | harness id + inject + `AgentAdapter` (기존 wire 재사용 가능) |
| Full | Claude, Codex, Grok | provider + agent + backend + vault OAuth recipe |

`src/cli.ts`에 제공자 분기를 넣지 않는다. lifecycle이 정말 다를 때만.

---

## COMMON model

교차 와이어는 COMMON으로 변환한다. 같은 패밀리는 보통 native relay 또는 passthrough를 사용한다. 계정·모델을 고르는 정책과 와이어 변환은 별개다. [현재 경로와 예외](./PROXY_PROTOCOL.md#6-게이트웨이-분기)를 확인한다.

| Path family | Providers |
|---|---|
| `messages` | claude |
| `responses` | codex |
| `generateContent` | agy / gemini |
| `chat-completions` | grok / xai / pi / zai |
| `binary` | cursor (`AgentService/Run` HTTP/2), devin (`GetChatMessage` `connect+proto`) — **항상** COMMON 또는 전용 surface. passthrough 금지. Devin JSON chat은 415 |

판정은 제공자 이름이 아니라 **요청 path** (`wireFamilyForPath`) vs **백엔드 credential 패밀리**.

### Request / message / parts

```ts
CommonPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mime: string; data: string }          // raw base64, data-URL 아님
  | { type: 'thinking'; text: string; signature?: string; opaque?: boolean }

CommonMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string                    // fallback. parts가 있으면 parts 우선
  parts?: CommonPart[]
  toolCalls?: { id, name, arguments }[]
  toolCallId?: string
  toolName?: string
  isError?: boolean
}

CommonRequest = {
  model, system?, messages, tools?, toolNamespaces?,
  toolChoice?, parallelToolCalls?, stream, maxTokens?, temperature?,
  reasoningEffort?,          // high / low / …
  thinking?,                 // enabled | disabled | auto
  sourceFamily?,             // 서버가 넣음. 백엔드의 교차 thinking 정책에 사용
}
```

규칙:

- `thinking.signature` / `opaque`는 **같은 패밀리로 다시 나갈 때만** 재주입. 교차면 drop. Claude unsigned thinking을 Codex에 넣으면 400.
- 이미지를 못 받는 백엔드는 drop. 대체 텍스트를 만들지 않음.
- `system`은 `CommonRequest.system`에 모은다. 메시지 `role: system`은 백엔드가 fold.

### Native tools (builtins)

```ts
CommonToolDef = {
  name, description?, parameters?, strict?, builtinType?,
  native?: { kind: string; raw: unknown }
}
```

| kind | 출처 | 아는 백엔드 |
|---|---|---|
| `web_search` | Claude `web_search_*`, Codex `web_search`, Gemini `google_search` | claude / codex / agy (각자 와이어로 replay) |
| `anthropic_builtin` | `bash_20250124` 등 | claude raw replay. `bash_*`/`text_editor_*`는 다른 백엔드에 공개 스키마 function으로 |
| `codex_builtin` | Responses builtin | codex only |
| `codex_custom` | `apply_patch` (freeform) | codex raw. 다른 백엔드는 `{input: string}` function |
| `codex_namespace` | `multi_agent_v1` 그룹 | 교차 시 `${ns}__${name}` flatten |
| `gemini_builtin` | Gemini 기타 builtin | agy only |

같은 family가 아닌 백엔드는 **`crossWireTools` / `crossWireFunctionTool`만** 쓴다 (`src/proxy/native-tools.ts`). function 형태가 없는 builtin은 빼고 요청한다. 빈 function으로 위장하지 않는다. 백엔드 모델의 내장 op(Cursor exec op)를 하네스 툴로 바꾸는 규칙도 같은 모듈에 있다 — [NATIVE_TOOLS.md](NATIVE_TOOLS.md).

### Events

```ts
CommonEvent =
  | { type: 'text'; text }
  | { type: 'thinking_delta'; text?; signature? }
  | { type: 'image'; mime, data }
  | { type: 'tool_call_delta'; index, id?, name?, argsDelta? }
  | { type: 'tool_call'; id, name, arguments }   // 서버가 delta를 모은 뒤 한 번에
  | { type: 'done'; finishReason? }
  | { type: 'error'; message }
```

에이전트 어댑터는 주로 `text` / `tool_call` / `done`을 프레임한다. 못 나르는 이벤트는 `''`를 반환 (스트림을 닫지 말 것).

바이너리 백엔드는 `parseStreamChunk` 대신 `createBinaryParser` + 필요하면 `executeRequest` (Cursor HTTP/2).

---

## Provider adapter (`src/providers`)

`ProviderAdapter` (`base.ts`): vault credential 조회, login, usage, refresh. **원칙: host credential/Keychain/host 파일/host env를 읽지 않는다.** 모든 런타임 조회는 `readVaultAccountCredential(provider, accountName)` (`src/providers/vault-credential.ts`) — vault user가 없는 계정은 credential 없음.

- 모듈 추가 후 `src/providers/index.ts` 등록.
- 사용자가 치는 별명은 `normalizeProvider()` / `KNOWN_TARGET_PROVIDERS`.
- 시크릿은 컨테이너 안 native 파일 모양 그대로 (`src/docker/credentials.ts` `getProviderCredPath`).
- 메타데이터는 `account-store.ts`. README/로그에 시크릿 금지.

| Method | 구현할 때 |
|---|---|
| `login` | API key 플로우 (zai, pi+`PI_AUTH_JSON`, agy). `vaultUser`에 `writeVaultCredential`으로 직접 기록 |
| `getLoginCommand` | vault `docker exec`에 넘길 argv. 없으면 vault OAuth 불가 (pi) |
| `getUsage` / `getQuotas` | 안정적인 쿼터 API가 있을 때만. remaining %는 used로 뒤집을지 문서화 |
| `isExpired` / `refresh` | 만료+갱신이 안전할 때만. 갱신 결과는 vault에만 기록 (host 동기화 없음) |

---

## Native agent (frontend)

게이트웨이가 이미 아는 와이어면 **agent 어댑터를 새로 만들지 않는다** (Pi→grok, `asx cursor`→grok/claude).

1. `src/cli-surface.ts` — `HARNESS_IDS` (+ alias)
2. `src/gateway/launch.ts` — `getAgentBinary`, bypass 플래그, (cursor면) 바이너리 해석/설치
3. `src/proxy/inject.ts` — scratch home + dummy cred + base URL. 세션/훅/도구는 유저 하네스 홈에 심링크. `config.toml` 등 override 파일은 복제 후 덮어씀. auth는 공유하지 않음.
4. 필요하면 `AgentAdapter` (`parseRequest`, `formatStreamChunk`, `formatResponse`, `formatModels`) + `adapters/index.ts` `AGENTS`
5. 전용 HTTP surface가 있으면 `gateway/server.ts` (예: Devin `/exa.*`)
6. `inject.test.ts` + adapter/server 테스트

호스트에 없는 바이너리:

- vault login용 OAuth CLI → `harness-install.ts` (아래)
- 호스트 전용 바이너리(agent-local) → launch-time installer. vault recipe에 넣지 말 것

---

## Backend adapter

1. `src/proxy/adapters/<id>.ts` — `buildRequest`, `parseStreamChunk` (또는 binary parser)
2. `adapters/index.ts` `BACKENDS`
3. `src/proxy/models.ts` 기본 모델 + `ASX_<ID>_MODELS`
4. `refreshBackendChoices`에 라이브 카탈로그 URL이 있으면 추가
5. `adapters.test.ts` / `parts-thinking.test.ts`에 교차 손실을 명시

`buildRequest`는 vault의 raw credential만 받는다. 에이전트에게 시크릿을 주지 않는다.

---

## Vault login + harness installer

`asx login` 기본 경로. 이미지에 CLI를 굽지 않는다. 첫 로그인 때 `/opt/asx-harnesses`에 lazy install.

| 넣을 곳 | 하는 일 |
|---|---|
| `src/engine/harness-install.ts` `HARNESS_RECIPES` | `id`, `bin`, `kind: 'oauth' \| 'api-token'`, `npmPackage` 또는 `installer`/`installScript` |
| `OAUTH_HARNESS_IDS` | oauth면 추가. zai 같은 api-token은 넣지 않음 |

npm 으로 설치하는 CLI 는 `npmVersion` 으로 버전을 고정한다. `asx login` 때 설치된 버전이 핀과 다르면(더 높아도) 재설치한다.
| `src/docker/vault-login.ts` `resolveVaultLoginPlan` | argv + 특수 env (cursor: `AGENT_CLI_CREDENTIAL_STORE=file`) |
| `src/docker/credentials.ts` `getProviderCredPath` | 컨테이너 안 native 파일 경로 + fallback |
| 인스톨러 부작용 | grok 심볼릭 링크 정규화, devin setup 실패 허용, cursor per-user `~/.local/bin` |

`kind: 'api-token'` → `ensureHarness`는 which/install을 건너뛴다.

호스트 `asx <harness>`는 vault에 설치된 바이너리를 쓰지 않는다. 코딩 UX는 항상 호스트 spawn.

---

## Models / usage / dashboard

- `id` = 에이전트 피커에 보이는 가상 id (`<account> <Pretty>` 등)
- `model` = upstream id
- `effort` = 백엔드가 받을 때만
- 주입 기본 모델과 피커 표시 순서를 분리한다. 명시 `--model` 선택을 `[auto]` 우선 정렬로 덮어쓰지 않는다.
- 계정별 카탈로그 표시와 Auto 후보는 별개다. [피커 스코프와 Auto 정책](../ARCHITECTURE.md#auto-routing)을 적용한 뒤 `formatModels`에서 그 순서를 유지한다.
- 쿼터 라벨은 풀 범위를 드러내야 한다. 모델·기능 전용 한도를 공용 한도로 취급하면 관련 없는 Auto 요청까지 계정을 바꿀 수 있다.
- `getUsage` 한 줄: `<label>: [bar] used X% - resets yyyy-MM-dd HH:mm`
- `getQuotas()` 윈도우 순서 = 텍스트 줄 순서. `windowStart`는 API 주기 (fetch 시각 금지)
- 쿼터를 모르면 `[]` 또는 메서드 생략

---

## Tests (최소)

| 변경 | 테스트 |
|---|---|
| credential | `src/providers/*.test.ts` |
| vault plan / cred path | `vault-login.test.ts`, `credentials.test.ts` |
| installer recipe | `harness-install.test.ts` |
| wire adapter | `adapters.test.ts`, `parts-thinking.test.ts` |
| inject | `inject.test.ts` |
| 전용 RPC | `devin-rpc.test.ts` 등 |
| launch / binary | `launch.test.ts` |

```bash
npm test
npm run build
```

---

## Release checklist

복사해서 이슈/PR에 붙인다.

### 공통

- [ ] Shape 결정 (credential / backend / agent / full) — 불필요한 어댑터를 만들지 않음
- [ ] `docs/providers/<id>.md` 작성 (왜 + API + vault + COMMON 손실)
- [ ] `docs/providers/README.md` 표, `PROVIDER_MATRIX.md`, 필요하면 `ARCHITECTURE.md` / README 표
- [ ] 바이너리 와이어면 JSON 415 / 가짜 에러(Devin `resource_exhausted`)를 문서에 명시
- [ ] 라이브 조합은 `scripts/live-matrix.mjs` + [`MATRIX_LIVE_REPORT.md`](./MATRIX_LIVE_REPORT.md)
- [ ] 시크릿을 샘플·로그·커밋에 넣지 않음

### Credential

- [ ] `src/providers/<id>.ts` + `index.ts` + `normalizeProvider` alias
- [ ] 컨테이너 native 파일 모양 그대로 `writeVaultCredential`
- [ ] (있으면) `getUsage`+`getQuotas`+`refresh` vault 기반 테스트

### Vault

- [ ] `HARNESS_RECIPES` + oauth면 `OAUTH_HARNESS_IDS`
- [ ] `resolveVaultLoginPlan` (api-token / oauth argv / 특수 env)
- [ ] `getProviderCredPath` + 실제 CLI가 쓰는 fallback
- [ ] 인스톨러가 root-only 링크를 만들면 정규화 (grok 패턴)
- [ ] `asx login <id>`로 컨테이너 안에서 로그인 → host `asx list`에 계정 출현

### Backend

- [ ] `BackendAdapter` 등록, 기본 모델, 라이브 models URL 또는 명시적 내장 기본값
- [ ] 피커 범위, 명시 계정 선택 유지, 해당 모델에만 적용되는 Auto 쿼터 및 pre-output 실패 테스트
- [ ] same-family면 `wireFamilyForProvider`가 올바른 패밀리인지 확인
- [ ] binary면 `executeRequest` / `createBinaryParser`, passthrough 제외
- [ ] native builtin: 아는 kind만 replay, 나머지 drop
- [ ] thinking/signature 교차 정책 (Claude 패턴)
- [ ] `isRetryable`이 필요하면 200-바디 코드까지 (ZAI 패턴)
- [ ] 교차 손실을 테스트에 명시

### Frontend

- [ ] `HARNESS_IDS` / alias
- [ ] `getAgentBinary` + inject (격리 home, dummy cred, base URL)
- [ ] 기존 wire면 어댑터 재사용. 전용 RPC면 gateway surface
- [ ] 호스트 전용 바이너리면 launch install (vault recipe와 분리)
- [ ] bypass 플래그는 CLI가 실제로 받는 것만
- [ ] `asx <harness>` → 피커에 가상 모델 → 다른 계정 백엔드로 한 턴

### 하지 말 것

- [ ] 제공자 쌍 converter (`claudeToCodex.ts` 금지)
- [ ] 하네스가 안 치는 API (Gemini Interactions, Codex WS, image generation, …)
- [ ] stock `cursor-agent`에 base-url 강제 / AgentService 서버를 frontend로 구현
- [ ] vault에 `agent-local` 넣기
- [ ] unknown builtin을 fake function으로 보내기
