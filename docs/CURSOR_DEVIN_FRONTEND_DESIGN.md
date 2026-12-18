# `asx cursor` / `asx devin` Frontend 지원 설계

> 초기 설계와 실측 기록이다. 현재 카탈로그 범위·`[auto]`·Devin 모델 UID는 [Cursor](./providers/cursor.md), [Devin](./providers/devin.md), [Auto 라우팅](../ARCHITECTURE.md#auto-routing)을 확인한다.

> 상태: Phase 1·2 구현됨 (`asx cursor` / `asx devin`). 2026-09-14 라이브 매트릭스 66/66.
> **Devin 백엔드** `GetChatMessage` 필드 번호는 CLI 3000.10.21 트래픽으로 확정 (`src/proxy/adapters/devin.ts`). JSON chat은 415 / 가짜 `resource_exhausted`.
> **Devin 프론트엔드** `/exa.*` synthetic RPC와 `devin-agent` proto 번호는 여전히 이름 순서 best-effort (게이트웨이는 JSON도 받음).
> 근거는 `docs/PROVIDER_MATRIX.md`, `docs/providers/devin.md`, 두 CLI 바이너리 역분석.
> 핵심 결론: **둘 다 기술적으로 가능**하지만 접근 방식이 완전히 다르다.
> - cursor: 별도 배포판 `agent-local`이 커스텀 endpoint를 **공식 지원** → asx는 env 주입만 하면 됨 (기존 harness 패턴).
> - devin: `credentials.toml`의 `api_server_url`로 리디렉션 가능하지만, asx가 **Connect-RPC 서버를 직접 구현**해야 함 (신규 agent adapter + proto codec + RPC surface).

## 0. 공통 배경 — `asx <harness>` 등록 절차

새 harness 추가 시 기존 5개(claude/codex/agy/grok/pi)가 따르는 경로:

| 위치 | 역할 |
|---|---|
| `src/cli-surface.ts` | `HARNESS_IDS`에 id 추가 (`'cursor'`, `'devin'`). `cli.ts`가 이 배열로 commander 서브커맨드 자동 생성 |
| `src/gateway/launch.ts` | `getAgentBinary()`: frontend id → 실행 바이너리명 매핑. `planHostAgentLaunch()`: bypass 플래그 매핑 |
| `src/proxy/inject.ts` | `injectProxyEndpoint()`에 frontend 케이스 추가: 격리된 config home + env 주입 + 모델 목록 주입 |
| `src/gateway/models.ts` | `virtualModelIdsForLaunch()`: `<account>--<model>` virtual ID 목록 — 변경 불필요, 자동 재사용 |
| `src/proxy/adapters/index.ts` | agent adapter 등록 — **cursor는 불필요**(기존 grok/claude wire 재사용), **devin은 신규 `devinAgent` 필요** |

실행 흐름: `asx cursor` → `launchHarness` → `ensureGatewayRunning()` → `planHostAgentLaunch` → `setupAgentProxyEnv` → `injectProxyEndpoint(frontend='cursor', …)` → `spawn(binary, args, {env, stdio:'inherit'})`.

중요: frontend로서의 cursor/devin은 **credential 불필요** — 추론은 gateway 뒤 backend 계정으로 가므로 CLI에는 dummy credential만 주입한다. 기존 `cursor`/`devin` provider adapter는 backend용 credential/usage 관리이며 이번 작업과 무관.

---

## 1. `asx cursor` 설계

### 1.1 전제: `agent-local` 바이너리

stock `cursor-agent`는 `--base-url`을 거부한다 (`Error: --base-url can only be used with agent-cli-local`; `localAgentRuntime` 미주입 빌드). 커스텀 endpoint는 **별도 배포판 `agent-local`**(Cursor Agent Local / "Cursor Private Inference" 빌드, 동일 코드베이스)에서만 동작.

역분석으로 확인된 `agent-local` 인터페이스 (`local-agent-provider-config.ts`):

```
agent-local --authless \
  --base-url http://127.0.0.1:8080/v1 \   # or CURSOR_LOCAL_AGENT_BASE_URL / ANTHROPIC_BASE_URL
  --local-agent-api-key asx-proxy-dummy \ # or CURSOR_LOCAL_AGENT_API_KEY / ANTHROPIC_AUTH_TOKEN
  --model '<account>--<model>'
```

- wire: flag help 기준 **"OpenAI-compatible or Anthropic Messages"** → asx의 기존 `POST /v1/chat/completions`(grokAgent) 또는 `POST /v1/messages`(claudeAgent)에 그대로 매핑. **신규 agent adapter 불필요.**
- `--authless`/`CURSOR_ENABLE_AUTHLESS=1`: Cursor 로그인·telemetry·backend service 전부 off. authless에서 base-url이 cursor.sh/cursor.com이면 차단 → asx는 `127.0.0.1`이라 무관.
- 쉼표 구분 multi-endpoint failover 지원 — asx는 단일 gateway만 지정.
- `CURSOR_LOCAL_AGENT_MAX_RETRIES` (기본 10): 로컬 gateway에는 0~1로 낮추는 것 고려.
- `AGENT_LOCAL_MODELS` env가 존재한다는 외부 사례(cursor-local-acp 브리지 README) — 모델 목록 주입에 활용 가능성 (PoC에서 확인).
- `CURSOR_LOCAL_AGENT_HEADERS`로 추가 헤더 가능 — `X-ASX-Profile` 백엔드 핀 전달에 활용 가능.

### 1.2 바이너리 해결 전략 (가장 큰 리스크)

`agent-local`은 공개 npm/`cursor.com/install`에 없음. 해결 순서:

1. `ASX_CURSOR_AGENT_LOCAL` env로 사용자가 바이너리 경로 직접 지정 (최우선 — 명시적)
2. PATH에서 `agent-local`, `cursor-agent-local` 순서로 탐색 (`AGENT_LOCAL_COMMAND`도 절대경로면 인정 — cursor-local-acp 관례)
3. 공식 설치 위치 `~/.local/bin/{agent-local,cursor-agent-local}`
4. Cursor Private Inference 데스크톱 설치 내부에서 추출된 CLI 경로 탐색 (macOS: `…/Cursor Private Inference.app/Contents/Resources/…`)
5. 없으면 호스트에서 공식 installer 실행 (vault `cursor-agent` 레시피와 별개):
   `curl -fsSL 'https://cursor.com/internal-local-install?darwin=true&channel=prod' | bash`
   (linux/win32는 OS 쿼리만 다름. Windows는 `irm '…?win32=true&channel=prod' | iex`)
6. 그래도 없으면 에러.

주의: `getAgentBinary('cursor')`가 `'cursor-agent'`가 아니라 **`agent-local`**을 반환해야 함 — stock cursor-agent로 실행하면 즉시 실패.

#### 배포·갱신 (2026-09 조사)

두 개의 서로 다른 파이프라인이다.

| | 공개 CLI (`asx login cursor` / vault) | Agent Local (`asx cursor` / 호스트) |
|---|---|---|
| 부트스트랩 | `https://cursor.com/install` | `https://cursor.com/internal-local-install` |
| 패키지 | `agent-cli-package.tar.gz` | `agent-cli-local-package.tar.gz` (win: `.zip`) |
| 설치 위치 | `~/.local/share/cursor-agent` + `agent`/`cursor-agent` | `~/.local/share/cursor-agent-local` + `agent-local`/`cursor-agent-local` |
| 공식 문서 | `cursor.com/docs/cli/installation` | 없음 (internal 라우트) |

- 부트스트랩 URL의 경로는 **버전이 아니다.** Vercel이 `cache-control: max-age=0`으로 요청마다 스크립트를 만들고, 본문의 `VERSION=` / `URL_PREFIX=`만 바꾼다. `x-matched-path`는 `/internal-local-install`.
- `?channel=prod` (기본, asx가 사용) vs `?channel=lab` — 같은 경로에서 다른 빌드를 박는다. 예: prod `2026.09.10-fd3934a`, lab `2026.09.14-ff4bd86`. 버전 형식은 `YYYY.MM.DD-<git short sha>`.
- 실제 바이너리: `https://downloads.cursor.com/lab/{version}/{os}/{arch}/agent-cli-local-package.tar.gz`. CDN의 `/lab/`은 채널이 아니라 CLI 아티팩트 네임스페이스. 공개 CLI도 같은 트리의 `agent-cli-package.tar.gz`.
- `?darwin=true` / `?linux=true` / `?win32=true`는 스크립트 종류(.sh vs .ps1)만 고른다. bash 스크립트는 `uname`으로 OS/arch를 다시 판별한다.
- `/internal-local-install-<slug>`는 같은 스크립트의 unguessable 별칭이다. 슬러그는 버전과 무관하고 로테이션 증거 없음. asx는 슬러그 없는 안정 경로만 쓴다. 틀린 슬러그는 `/[handle]` 마케팅 페이지로 떨어진다.
- 설치 이후 업데이트는 이 URL을 다시 치지 않는다. `agent-local update` / auto-update가 `dashboardClient.getCliDownloadUrl({channel})`을 호출한다. product `agent-cli-local`이면 channel `lab` → `agent-cli-local-lab`, 그 외 → `agent-cli-local-prod`. 오버라이드 env: `AGENT_CLI_UPDATE_CHECK_URL` (`{channel}` placeholder).
- `konsumer/cursor-agent-acp`는 stock `cursor-agent`를 ACP로 감싼다 (커스텀 base-url 불가). BYOK/로컬 endpoint는 `fat-huhu/cursor-local-acp` + `agent-local` 경로.

### 1.3 `injectCursorProxy()` (신규)

```ts
// src/proxy/inject.ts — injectProxyEndpoint()에 케이스 추가
} else if (prov === 'cursor') {
  injectCursorProxy(tmpDir, proxyBaseUrl, env, choices.map((c) => c.id));
}
```

구현 내용:

- 격리 home: `env.CURSOR_CONFIG_DIR = <tmpDir>/cursor` (cli-config.json 위치) — stock과 동일 config dir 스킴 가정, PoC에서 확인
- `env.CURSOR_LOCAL_AGENT_BASE_URL = <gateway>/v1` (flag보다 env 우선순위는 낮지만 passthrough args와 무관하게 동작)
- `env.CURSOR_LOCAL_AGENT_API_KEY = 'asx-proxy-dummy'`
- `env.CURSOR_ENABLE_AUTHLESS = '1'` — Cursor 계정 없이 backend 모델 사용 가능
- `env.CURSOR_LOCAL_AGENT_MAX_RETRIES = '1'`
- 기본 모델: `spawnArgs`에 `--model <virtual-id>` 주입(사용자가 `--model`을 이미 넘겼으면 존중)하거나 `AGENT_LOCAL_MODELS`로 목록 노출 — PoC로 확정
- `CURSOR_LOCAL_AGENT_HEADERS`에 `X-ASX-Profile: <backend>` 주입 (환경변수 방식이라 기존 `X_ASX_PROFILE` env와 중복되지만 CLI→gateway 요청에 실리는 헤더라 유효)

### 1.4 PoC 검증 항목 (구현 착수 전)

| # | 확인 내용 | 방법 |
|---|---|---|
| 1 | `agent-local` 바이너리 획득 경로 | Private Inference 빌드 소유 여부 확인 |
| 2 | 실제 wire 선택 로직 | 로컬 echo 서버에 base-url 지정 → 요청 path/headers 관찰 (`/chat/completions` vs `/messages`, `Authorization: Bearer` vs `x-api-key`) |
| 3 | `GET /v1/models` 호출 여부 | 동일 관찰 — asx는 이미 서빙하므로 호출해도 무방 |
| 4 | 스트리밍 필수 여부 / tool call 스키마 | 간단 프롬프트 + tool 유도 |
| 5 | `--authless` + `127.0.0.1` 조합이 차단 규칙에 걸리지 않는지 | cursor.sh 차단만 확인됨, loopback은 허용 추정 |
| 6 | `AGENT_LOCAL_MODELS` env 실존/형식 | `strings` + 실행 확인 |

### 1.5 대안(보류): stock `cursor-agent --agent-endpoint`

`--agent-endpoint`/`CURSOR_API_ENDPOINT`로 Connect-RPC host를 가리킬 수 있고 `network.useHttp1ForAgent`로 HTTP/1.1+SSE까지 내려지지만, 상대 프로토콜이 `agent.v1.AgentService` **stateful agent orchestration bidi RPC**(세션 상태 + tool 협상 + Jyh cipher + gzip 프레임)라 서버 전체 구현이 필요. proto 스키마는 `cursor-proto.ts`에 이미 상당 부분 RE돼 있으나 서버 방향은 별개의 대규모 작업 → **agent-local 경로가 막힐 때만 검토**.

---

## 2. `asx devin` 설계

### 2.1 전제: `api_server_url` hijack

devin CLI는 Rust 바이너리(chisel/windsurf-api-client)이며 endpoint 재지정 수단이 두 겹으로 확인됨:

- `credentials.toml`(`$XDG_DATA_HOME/devin/`)의 `api_server_url` 필드 — `CredentialsFile` struct가 `{windsurf_api_key, api_server_url, devin_webapp_host, devin_api_url, dangerously_skip_plugin_authentication}` 5개 필드를 직접 읽음
- `WINDSURF_API_SERVER_URL` env override
- 로그인 응답 `ExchangePkceAuthorizationCodeResponse`가 `{api_key, api_server_url, devin_webapp_host, api_url}`을 반환 → 엔터프라이즈 배포를 위한 first-class per-account override

즉 asx는 격리된 `XDG_DATA_HOME`에 아래 credentials.toml을 써서 CLI를 gateway로 유도한다:

```toml
windsurf_api_key = "asx-proxy-dummy"
api_server_url = "http://127.0.0.1:8080"
```

### 2.2 근본적 차이 — 서버 구현이 필요

다른 harness는 env로 기존 `/v1/*` endpoint에 연결하면 끝이지만, devin CLI가 말하는 프로토콜은 **Connect-RPC(HTTP POST, proto body, server-streaming envelope)** — 기존 wire 어댑터 어디에도 해당하지 않는다. asx gateway에 devin 전용 RPC surface를 추가해야 한다.

CLI가 호출하는 RPC 표면 (바이너리 strings + asx backend 지식 기반):

| RPC | 용도 | asx 구현 |
|---|---|---|
| `SeatManagementService/GetUserStatus` | auth status + plan/quota | **필수** — synthetic UserStatus 반환 (can_use_cli 등) |
| `SeatManagementService/GetCliTeamSettings` | 팀 정책 (`allowed_model_uids`, `default_model_uid`, `cli_allowed_version_constraint` 등 다수 필드) | **필수(추정)** — 허용적 TeamConfig 반환. `cli_allowed_version_constraint` 미설정 주의(버전 강제 가능성) |
| `ApiServerService/GetCliModelConfigs` | 모델 목록 `CascadeModelConfigData{client_model_configs: ClientModelConfig[]}` | **필수** — virtual 모델을 `ClientModelConfig`로 변환 |
| `ApiServerService/GetChatMessage` | 추론 — `ChatMessageResponse` 스트림 (delta_tokens, `ChatToolCall{id,arguments_json,is_custom_tool_call}`, `ModelUsageStats`) | **필수** — 신규 `devinAgent` adapter |
| `ApiServerService/AssignModel`(+`AssignModelStarting`) | 모델 전환 시 `assignment_jwt` 발급 | 조건부 — 모델 picker 변경 시 호출될 수 있음, synthetic 응답 |
| `GetWebSearchResults`, `GetImageCaption`, `GetDevstralStream`, `RecordTrajectorySegmentEvents`, `SubmitBugReport`, `GetAccountManagedPlugins`, `Add/RemoveUserManagedPlugin` | 부가 기능 | stub: unimplemented 또는 빈 응답 — CLI가 어디까지 필수로 여기는지 PoC로 측정 |
| `ProductAnalyticsService/BatchRecordAnalyticsEvents`, `AttributionService/Attribution` | telemetry | stub 200 또는 거절 무시 확인 |
| `ExchangePKCEAuthorizationCode`/`ExchangeDevinCLIPKCECode` | `devin auth login` | 불필요 — credentials.toml을 직접 쓰므로 login 경유 안 함 |
| deployment 해결 | `CachedDeployment{api_server_url, devin_webapp_host, devin_api_url, webapp_host, api_url, version, identity_digest, fetched_at_secs, payload}` | PoC에서 관측 — `api_server_url` 명시 시 해결 단계를 건너뛰는지 확인 |

### 2.3 wire codec

- transport: Connect-RPC server-streaming. envelope = `flags(1B) + len(4B BE) + payload`; 종료 프레임 flag `0x02` + JSON trailer.
- content-type: **upstream `GetChatMessage`는 `application/connect+proto`만**. 언프레임 JSON은 415. Connect-JSON은 200 + 가짜 `resource_exhausted`. Status/models RPC는 JSON을 받는다.
- 재사용 자산: `src/proxy/adapters/cursor-proto.ts`의 minimal codec — `encodeField`(wire 0/1/2/5), `decodeFields`, `splitFrames`, `frameMessage`.
- 스키마: **백엔드 요청/응답 필드 번호는 라이브 캡처로 확정** (`docs/providers/devin.md`). 프론트엔드 synthetic `/exa.*` 와 `devin-agent` 쪽 번호는 이름 순서 best-effort.
- `translate_to_windsurf_protobuf` 심볼 존재 → CLI 내부에서 proto 변환 레이어 확인됨.

### 2.4 신규 `devinAgent` adapter (`src/proxy/adapters/devin-agent.ts`)

```
devin CLI → POST /exa.api_server_pb.ApiServerService/GetChatMessage (connect+proto envelope)
  → parseAgentRequest: proto decode → CommonRequest (messages, tools, model_uid → virtual id)
  → resolveChoice/계정 라우팅 (model_uid = '<account>--<model>' virtual id 그대로)
  → backend adapter (기존 7종)
  → COMMON events → ChatMessageResponse proto → Connect envelope 프레임 스트림
```

모델 라우팅: `GetCliModelConfigs` 응답의 `ClientModelConfig.model_uid`에 virtual id를 넣으면 CLI picker에 계정별 모델이 그대로 노출된다. 게이트웨이로 들어오는 JSON chat은 `modelOrAlias` / `model`을 본다. **upstream으로 나갈 때** 모델 id는 proto `f21` 문자열이다.

`ClientModelConfig` 필수 필드 매핑안: `model_uid`(virtual id), `model_info.model_name`/`chat_model_name`, `model_info.max_output_tokens`, `model_features.supports_tool_calls=true`, `allowed_tiers`/`is_recommended` 등 display 필드. PoC로 최소 필드셋 확정.

### 2.5 `injectDevinProxy()` (신규)

- `env.XDG_DATA_HOME = <tmpDir>/xdg` 격리 → `<tmpDir>/xdg/devin/credentials.toml` 작성 (위 TOML)
- `env.WINDSURF_API_SERVER_URL = <gateway>` 도 병행 설정 (credentials 읽기 전 env가 우선할 수 있음)
- `DEVIN_API_URL`은 platform API(api.devin.ai)용 — session 공유 등 부가 기능이 부륯 수 있으나 chat 경로와 무관, 필요 시 gateway로 지정
- `devin auth status` 등이 dummy key로 로컬 서버를 찌르므로 GetUserStatus 응답이 곧 로그인 상태가 됨

### 2.6 gateway 통합

- `detectSourceProvider` 확장 대신 **RPC path prefix 매칭** 추가: path가 `/exa.`로 시작하면 devin surface로 디스패치 (`server.ts` 라우터 상단에서 Connect-RPC 핸들러로 위임).
- devin surface는 기존 COMMON/백엔드/계정 라우팅을 그대로 태우고, 응답만 Connect-envelope로 직렬화 — gateway 외부 API(`/api/accounts`, dashboard)와 무관.
- `X-ASX-Profile`/`ASX_ACTIVE_PROFILE` 기본 계정 지정 재사용.

### 2.7 PoC 검증 항목

| # | 확인 내용 | 방법 |
|---|---|---|
| 1 | CLI가 실제로 호출하는 RPC 전체 목록과 순서 | `WINDSURF_API_SERVER_URL=http://127.0.0.1:9000` + raw 로깅 서버 + 최소 credentials.toml → `devin` 실행, 모든 요청 path/content-type/body 기록 |
| 2 | GetChatMessage 요청/응답 proto 스키마 (field numbers) | 위 캡처의 proto body decode(`decodeFields`) + 바이너리 embedded descriptor 추출 |
| 3 | streaming 여부 (unary vs connect-streaming) | 요청 `Connect-Protocol-Version`/`Content-Type` 관찰 |
| 4 | deployment 해결 단계 존재 여부/경로 | 동일 캡처의 선행 GET 요청 관찰 |
| 5 | `devin auth status`/`devin login` 없이 credentials.toml만으로 기동되는지 | 격리 XDG_DATA_HOME으로 실행 |
| 6 | 최소 ClientModelConfig 필드셋 | GetCliModelConfigs synthetic 응답 반복 실험 |

### 2.8 대안(참고): devin CLI의 ACP 모드

바이너리에 ACP 서버 코드(`ACP_BACKEND`, `devin acp`류 심볼)가 있으나, ACP는 "agent를 클라이언트에 노출"하는 방향이라 asx의 inference 라우팅과 무관 — `api_server_url` hijack이 정공법.

---

## 3. 작업 분해

### Phase 0 — PoC (각각 독립 진행 가능)

1. cursor: `agent-local` 획득 + §1.4 항목 2~6 관찰
2. devin: §2.7 항목 1~6 로깅 프록시 캡처 + 스키마 확보

### Phase 1 — `asx cursor` (agent-local 경로, wire 변경 없음)

- [x] `HARNESS_IDS += 'cursor'` (+ `HARNESS_ALIASES['cursor-agent']='cursor'`)
- [x] `getAgentBinary('cursor')` → `agent-local` + `ASX_CURSOR_AGENT_LOCAL` override + PATH / `~/.local/bin` 탐색
- [x] 호스트에 없으면 `cursor.com/internal-local-install`로 `agent-local` 설치 (vault `cursor-agent`와 별개)
- [x] `injectCursorProxy()` 구현 (§1.3)
- [x] `--model` 주입 + `AGENT_LOCAL_MODELS` 주입
- [x] `inject.test.ts`에 cursor 케이스 추가
- [ ] bypass 플래그 매핑 (`--yolo` 등 agent-local의 승인 우회 플래그 — PoC에서 확인)
- [x] PROVIDER_MATRIX.md 업데이트 (frontend ❌→⚠️ conditional)

### Phase 2 — `asx devin` (서버 구현)

- [x] proto 스키마 주석 (`src/gateway/devin-rpc.ts` — frontend field number는 이름 순서 best-effort)
- [x] Connect-RPC surface: `src/gateway/devin-rpc.ts` — envelope codec + 라우팅
- [x] `devinAgent` adapter: ChatMessage → COMMON parse, COMMON → ChatMessageResponse stream
- [x] 백엔드 `devin.ts`: 라이브 캡처 기반 `connect+proto` 인코딩 + `f3`/`f9` 파서
- [x] `GetCliModelConfigs` → virtual 모델 변환기
- [x] `GetUserStatus`/`GetCliTeamSettings` synthetic 응답
- [x] `HARNESS_IDS += 'devin'`, `getAgentBinary('devin')='devin'`, `injectDevinProxy()`
- [x] stub RPCs + 미구현 메서드 graceful 응답
- [x] 테스트: adapter/RPC 단위 + gateway GetChatMessage 통합
- [x] 라이브 캡처로 backend field number 확정 (CLI 3000.10.21). 응답 tool-call 프레임 디코딩은 미착수

### Phase 3 — vault/배포

- [ ] vault 내 `agent-local` 바이너리 provisioning (비공개 배포 — 호스트 `ASX_CURSOR_AGENT_LOCAL` / PATH). `devin`은 기존 vault installer 재사용
- [x] frontend는 dummy credential 사용 (`injectCursorProxy` / `injectDevinProxy`) — backend 계정은 gateway가 선택

## 4. 리스크 정리

| 리스크 | 심각도 | 대응 |
|---|---|---|
| `agent-local` 바이너리 미배포/획득 불가 | 중간 | 호스트 first-launch에서 공식 Agent Local installer 실행; 실패 시 경로 안내. Path B(AgentService 서버)는 보류 |
| agent-local wire 상세 (모델 목록, tool call 스키마, 컨텍스트 관리) | 중간 | PoC echo 서버로 관찰 후 조정 |
| devin proto 스키마 RE 작업량 | 낮음(백엔드 확정) / 중간(프론트엔드) | backend field map은 캡처 완료. 응답 tool-call·`f31`은 후속 |
| devin CLI 버전 게이팅 (`cli_allowed_version_constraint`) | 중간 | synthetic TeamConfig에서 미설정/허용 값 |
| Cursor/Devin 측 프로토콜·배포 정책 변경 | 중간 | backend cursor adapter와 동일한 "experimental" 취급, 버전 고정 권고 |

## 5. 검증

- `npm test` + `npm run build` (기존 지침)
- 수동: `asx cursor` → TUI 기동 → backend 모델 응답 확인; `asx devin` → 동일
- 회귀: 기존 5개 harness (`asx claude` 등) 영향 없음 — 신규 케이스는 additive
