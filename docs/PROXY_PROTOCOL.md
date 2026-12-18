# ASX Proxy 프로토콜 표준화 확장

> 1–6절은 현재 프로토콜, 7–8절은 Phase 0–4의 설계 기록이다. 현재 계정 선택은 [Auto 라우팅](../ARCHITECTURE.md#auto-routing)을 참고한다.
> 2026-09 추가: Devin 백엔드 `application/connect+proto`(JSON 415), ZAI thinking 기본 off,
> Claude identity + `User-Agent` 패스스루, `Retry-After` / 415 fatal / passthrough→COMMON 폴백.
> 2026-09 실측 기준선: [`MATRIX_LIVE_REPORT.md`](./MATRIX_LIVE_REPORT.md) (66/66).
> 구현: `src/proxy/wire-family.ts` (패밀리 판정), `src/proxy/passthrough.ts` (rewrite + byte pipe),
> `src/proxy/server.ts` + `src/gateway/server.ts` (분기·count_tokens), 각 어댑터.
> 대상: `src/proxy/types.ts`, `src/proxy/adapters/*`, `src/gateway/server.ts`.
> 전제: hub-and-spoke COMMON은 유지한다. 프로바이더 쌍별 converter는 추가하지 않는다.

게이트웨이가 받는 네이티브 와이어를 **같은 스키마면 보존하고**, 다른 스키마일 때만 COMMON으로 정규화한다. COMMON은 에이전트 루프(텍스트·툴·thinking·이미지)를 나르는 표준이고, 만능 프로토콜 에뮬레이터가 아니다.

## 1. 왜 확장하나

Phase 1 이전에는 추론이 항상 COMMON을 탔다. 아래는 그 손실을 기록한 문제 진술이다. 지금은 가능한 경우 native relay나 passthrough를 사용한다.

```text
agent.parseRequest → CommonRequest → backend.buildRequest
upstream SSE → backend.parseStreamChunk → CommonEvent → agent.formatStreamChunk
```

당시에는 `asx claude`가 Claude 계정으로 가도 예외가 없었다. COMMON이 `content: string`과 `text | tool_call | done`만 알면, 같은 프로바이더인데도 아래가 사라진다.

| 손실 | 어디서 | 결과 |
|---|---|---|
| 이미지 / inline file | `toText()`, `anthMessagesToCommon`, `messagesToInput` | 비전 입력이 빈 텍스트가 됨 |
| Claude thinking block + signature | 메시지 parse가 `text`/`tool_use`/`tool_result`만 읽음 | 다음 턴 재주입 불가 |
| Claude extended thinking | 백엔드가 교차 경로 가정으로 `thinking: {type:'disabled'}` | 같은 프로바이더에서도 thinking 꺼짐 |
| Gemini thought / inlineData | `geminiContentsToCommon`이 `text`·`functionCall`만 | 이미지·thought 드롭 |
| Codex reasoning item / input_image | `messagesToInput`이 `input_text`만 | 이미지·reasoning 히스토리 드롭 |
| builtin tool (`web_search`, `bash_…`) | function schema로 납작해지거나 이름만 남음 | 네이티브 툴 호출 실패 |
| Claude `count_tokens` | 로컬 추정 | 같은 와이어인데도 upstream을 안 침 |

교차 경로에서 일부 손실은 정상이다. 문제는 **같은 와이어까지 깎는 것**이다.

## 2. 유지하는 원칙

1. **어댑터는 자기 와이어 ↔ COMMON만 안다.** `claude→codex` converter를 만들지 않는다.
2. **같은 스키마는 가능한 한 native relay/passthrough를 사용한다.** URL·인증·모델 ID를 매핑하고, 지원되는 원본 데이터를 보존한다. 백엔드별 필수 보정과 일반 passthrough의 제한적인 COMMON 폴백은 아래에 따로 설명한다.
3. **교차 스키마는 lossy가 기본이다.** 매핑이 확실한 파트만 살리고, 나머지는 drop. 침묵하지 말고 어댑터 주석과 테스트로 명시한다.
4. **서명·프로토콜 전용 블롭은 같은 백엔드에만 재주입한다.** Claude thinking signature를 Codex에 넣지 않는다. 예외는 provenance 태그가 있는 signature — agy가 발행한 `agy1.`-접두 signature는 태그가 출처를 증명하므로 교차 와이어를 거쳐 agy로 되돌아올 때 재주입 가능 (codex `function_call`처럼 signature 필드가 없는 와이어는 게이트웨이의 call_id stash가 보완).
5. **하네스가 안 치는 엔드포인트는 COMMON 밖이다.** Gemini Interactions, Codex WebSocket/realtime, 이미지·비디오 API는 COMMON 변환을 타지 않는다. 미디어·realtime은 `src/gateway/media.ts`에서 대응 백엔드로 전달한다. Responses 웹소켓은 계정 고정 Codex에서는 native relay, 모델 인식 경로에서는 HTTP 파이프라인 재생을 사용한다.

## 3. 전송 경로

```mermaid
flowchart TD
  Req["gateway inference"]
  Native{"native relay eligible?"}
  Relay["native relay"]
  Match{"passthrough eligible?"}
  Pass["passthrough<br/>rewrite auth + model"]
  Common["COMMON transcode"]
  Up["upstream"]

  Req --> Native
  Native -->|yes| Relay --> Up
  Native -->|no| Match
  Match -->|yes| Pass --> Up
  Match -->|no| Common --> Up
```

### 3.1 Native relay

계정 고정 relay는 `/asx-native/<provider>/<account>`에서 동작한다. Codex·Claude Code의
같은 제공자 런치라도 피커에 다른 계정 또는 Auto 항목이 있으면 계정 고정 URL을 쓰지 않는다.
대신 모델 인식 URL에서 각 요청의 계정과 실제 모델 ID를 결정한다. 관리되는 Claude Code가
Claude 계정으로 보내는 Messages·`count_tokens`는 이 경우에도 native relay를 사용한다.
관리되는 Codex의 Codex 대상 HTTP `/v1/responses`도 모델 제외 규칙과 thinking override
조건을 만족하면 native relay를 쓴다. 계정 고정 Codex는 Responses 웹소켓도 relay할 수 있다.

Relay는 게이트웨이 인증을 upstream 인증으로 바꾸고 ASX 내부·hop-by-hop 헤더를 제거한다.
모델 인식 Claude relay는 필요하면 모델 ID 외에 thinking, 슬롯에서 온 검색의 `tool_choice`,
다른 백엔드에서 생성한 검색 이력을 보정한다. 네이티브 클라이언트가 직접 연결한 트래픽과
바이트 단위로 동일하다는 뜻은 아니다.

### 3.2 Same-schema passthrough

같은 스키마란 **프로바이더 이름이 같다**가 아니라, 에이전트가 보낸 요청 바디의 스키마가 백엔드 upstream 바디 스키마와 같다는 뜻이다. HTTP 전체를 그대로 파이프하지는 않는다. vault credential로 인증 헤더와 URL은 항상 갈아끼운다.

| Agent wire | Backend | Same-schema? | 바디 | 스트림 |
|---|---|---|---|---|
| Claude Messages | Claude Messages | 예 | 모델 ID 매핑, thinking/이미지/툴 유지. 경로에 따른 보정은 위 참고 | Anthropic SSE |
| Codex Responses | Codex Responses (`chatgpt.com/.../responses`) | 예 | Responses 바디 유지, `store`/`stream` 등 백엔드 제약만 보정 | Responses SSE 그대로 |
| Gemini generateContent | Antigravity/Gemini generateContent | 예 | 모델 path + 바디 유지 | generateContent SSE 그대로 |
| Chat Completions | Grok Chat Completions | 예 | 바디 유지 | chat chunk SSE 그대로 |
| Claude Messages | Codex / Grok / ZAI / … | 아니오 | COMMON | COMMON events |
| Codex Responses | Claude / 기타 다른 와이어 | 아니오 | COMMON | COMMON events |
| Codex Responses | Grok Responses 보조 경로 | 조건부 | 지원되는 tool·input 타입이면 passthrough, 아니면 COMMON | 경로에 따라 다름 |
| Pi (Chat Completions) | Grok | 예 (wire만) | Pi는 grok agent 재사용. 백엔드가 grok이면 passthrough | 동일 |
| Pi | Claude / Codex | 아니오 | COMMON | COMMON events |

소스는 요청 경로의 와이어를 우선하고, 경로로 판정할 수 없으면 `detectSourceProvider()`를 사용한다. 대상은 credential의 provider로 판정한다(`src/proxy/wire-family.ts`).

```text
claude / claude-code          → messages
codex                         → responses
agy / gemini                  → generateContent
grok / xai / pi               → chat-completions
```

`sourceFamily === targetFamily`이면 일반적으로 passthrough 후보가 된다. Cursor 백엔드(`AgentService/Run` HTTP/2)와 Devin 백엔드(`GetChatMessage` `connect+proto`)는 패밀리 `binary`라 항상 COMMON. 일반 Codex passthrough는 비스트림 요청을 처리하지 않는다. 이 경우 COMMON 어댑터가 upstream 스트림을 누적한다.

passthrough가 하는 일만:

- 가상 모델 id → 실제 upstream 모델
- vault credential → `Authorization` / 프로바이더 필수 헤더
- Codex면 ChatGPT URL·`chatgpt-account-id`·`originator` 등 백엔드 제약
- Claude면 `claude-code` OAuth 헤더 + identity 시스템 블록 삽입 + 클라이언트의 `User-Agent`(없으면 `CLAUDE_CLI_USER_AGENT`). 에이전트가 보낸 `thinking` / tools / extra system은 유지
- ZAI면 에이전트가 `thinking`을 안 보낸 한 `thinking: {type:'disabled'}` 주입
- agy OAuth면 Code Assist로 재작성 — URL은 `daily-cloudcode-pa.googleapis.com/v1internal`, 바디는 `{project,model,userAgent,requestId,request}` 봉투, `User-Agent: antigravity/<ver>` 주입. SSE 응답은 `{"response":{…}}` 봉투라 `createSseUnwrapper`로 벗겨 일반 generateContent 스트림으로보냄
- 응답은 content-type이 에이전트가 기대하는 SSE면 바이트 통과. 비스트림이면 바디 통과
- Claude `POST /v1/messages/count_tokens`는 같은 스키마일 때 upstream으로 전달

하지 않는 일:

- 메시지를 COMMON으로 파싱
- Claude 백엔드에 `thinking: disabled` 강제 (그건 교차 경로만)
- 스트림 이벤트를 `text`/`tool_call`로 재조립

### 3.3 COMMON transcode

와이어가 다르거나 relay/passthrough로 처리할 수 없는 요청에서 사용한다.

```text
parseRequest → buildRequest → parseStreamChunk → formatStreamChunk
```

바꾸는 것은 COMMON **모양**이다. 어댑터 개수는 그대로 N이다.

## 4. COMMON 표준 (목표 타입)

파일은 계속 `src/proxy/types.ts`. 기존 필드는 유지하고, `content: string`만으로  interop하던 경로는 `parts`가 있으면 `parts`를 우선한다.

### 4.1 Part

메시지와 스트림이 공유하는 운반 단위.

```ts
type CommonPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mime: string; data: string }          // data: raw base64, data-URL 아님
  | { type: 'thinking'; text: string; signature?: string; opaque?: boolean };
```

규칙:

- `text` — 모든 백엔드가 이해한다.
- `image` — 백엔드가 이미지를 받으면 자기 와이어로 재포맷 (`image` / `inlineData` / `input_image`). 못 받으면 drop. 텍스트 대체 설명은 넣지 않는다.
- `thinking` — `signature`는 **같은 프로바이더 패밀리로 다시 나갈 때만** 붙인다. 교차면 `text`만 살리거나 전부 drop. `opaque: true`는 서명은 있는데 텍스트가 비어 있는 블록(재주입 전용). 교차 경로에서는 반드시 drop.

이미지 바이너리는 COMMON에 base64로 올린다. 디스크 참조(`file_id`)는 게이트웨이가 원본을 못 읽으므로 drop하거나, 나중에 별도 작업으로 다룬다.

### 4.2 Message

```ts
interface CommonMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;                 // 하위 호환. parts가 있으면 어댑터는 parts를 본다
  parts?: CommonPart[];            // 있으면 정규 표현
  toolCalls?: CommonToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}
```

마이그레이션: `parts`가 없으면 `content`를 `[{type:'text', text: content}]`로 본다. 기존 어댑터는 한 스프린트 동안 `content`만 채워도 동작한다.

`system`은 지금처럼 `CommonRequest.system`에 모은다. 메시지 배열의 `role: system`은 백엔드가 접는다. 바꾸지 않는다.

### 4.3 Tool def

```ts
interface CommonToolDef {
  name: string;
  description?: string;
  parameters?: any;
  strict?: boolean;
  builtinType?: string;            // 이미 있음. Anthropic bash_20250124 등
  native?: { kind: string; raw: unknown };  // 원본 builtin/namespace blob
}
```

- function 툴: 지금처럼 `name` + JSON schema.
- 네이티브 builtin: `native.kind`로 구분 (`web_search`, `anthropic_builtin`, `codex_namespace`, …). `raw`는 보낸 쪽 스키마 그대로.
- 백엔드가 `native.kind`를 모르면 그 툴을 빼고 요청한다. 빈 function으로 위장하지 않는다.
- Codex namespace flatten(`multi_agent_v1__spawn_agent`)은 교차 경로에서 유지한다. same-schema Codex는 flatten하지 않는다.

### 4.4 Request

지금 필드에 하나 추가한다.

```ts
interface CommonRequest {
  // 기존: model, system, messages, tools, toolNamespaces, toolChoice,
  //       parallelToolCalls, stream, maxTokens, temperature, reasoningEffort
  thinking?: 'enabled' | 'disabled' | 'auto';
}
```

`reasoningEffort`는 레벨(high/low/…). `thinking`은 on/off/auto. Claude `thinking.type`, Z.AI `thinking.type`, Cursor bracket `thinking=true`가 여기로 모인다. 교차 Claude 백엔드는 에이전트가 `enabled`여도 **signature를 되돌려주지 못할 때만** disabled로 내린다. 판정은 “에이전트 패밀리가 Claude인가”이다.

### 4.5 Event

```ts
type CommonEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking_delta'; text?: string; signature?: string }
  | { type: 'image'; mime: string; data: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argsDelta?: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | { type: 'done'; finishReason?: string }
  | { type: 'error'; message: string };
```

- `thinking_delta` — 에이전트가 thinking 와이어를 알면 프레임하고, 모르면 버린다 (텍스트로 합치지 않음).
- `image` — 생성 이미지를 에이전트 와이어로 낼 수 있을 때만. 입력 이미지와 같은 part 모양.
- `tool_call_delta` 누적 → 완성 `tool_call`은 지금 서버 동작을 유지.

`CommonResponse`(비스트림)도 같은 파트 배열을 가진다.

```ts
interface CommonResponse {
  text: string;
  parts?: CommonPart[];
  toolCalls?: CommonToolCall[];
  finishReason?: string;
}
```

## 5. 어댑터 규칙

각 어댑터는 자기 와이어에 대해 세 가지를 문서화한다. 구현 PR은 이 표를 테스트로 고정한다.

| 방향 | text | image | thinking | function tool | native builtin |
|---|---|---|---|---|---|
| Claude agent parse | 유지 | part | part + signature | 유지 | `builtinType` / `native` |
| Claude agent format | 유지 | 가능하면 block | Claude만 signature | 유지 | 해당 시 block |
| Claude backend build | 유지 | `source` image | 교차면 disable, 같은 패밀리면 통과 | 유지 | 알려진 type만 |
| Claude backend parse | 유지 | 있으면 part | `thinking_delta` | 유지 | — |
| Codex agent parse | 유지 | `input_image` → part | reasoning → thinking part | namespace flatten (교차만) | `native` |
| Codex backend build | 유지 | `input_image` | reasoning.effort만, signature 없음 | flatten 유지 | 알려진 Responses tool만 |
| Gemini agent/backend | 유지 | `inlineData` | thought → thinking + signature (`agy1.` 태그) | functionCall + `thoughtSignature` | `gemini_builtin` raw replay |
| Grok / Chat | 유지 | image_url → part | 없음. effort만 | function | `web_search`만 후보 |
| ZAI backend | 유지 | 지원 시 | 기본 `disabled`. enabled는 명시 thinking 또는 effort | function | drop |
| Cursor backend | 텍스트 | drop | 모델 param만 | MCP function | drop |
| Devin backend | 평탄 텍스트 | drop | 요청 미전송 / 응답 `f9`→`thinking_delta` | 요청 `f10` 전송, 응답 `f6` 도구 호출을 디코딩 | drop |

교차 Claude 백엔드 제약(현행 유지, 범위만 좁힘):

- 에이전트가 Claude가 아니면 `thinking: {type:'disabled'}`. Fable은 끄지 못하므로 omit.
- `temperature` / `top_p` / `top_k`는 보내지 않음.
- 히스토리의 Claude `signature`는 drop. thinking 텍스트를 넣어도 다음 턴 400이면 thinking part 전체를 drop.

## 6. 게이트웨이 분기

`src/gateway/server.ts` 추론 핸들러:

```text
1. 계정·모델 선택 및 credential 조회 (고정 / bare·alias / Auto)
2. 필요한 검색 도구를 대상이 실행할 수 있는지 확인
3. native relay 대상이면 relay
4. 그 외 passthrough 가능한 와이어면 rewrite(body, cred) → upstream → pipe
5. passthrough 불가면 agent → COMMON → backend
6. count_tokens: 지원되는 upstream으로 전달, 아니면 로컬 추정
```

`src/proxy/server.ts`의 별도 세션 프록시도 `sameWireFamily`를 공유한다. 실행 토큰의 Auto 범위와 native relay 결정은 게이트웨이에서 처리한다.

native HTTP relay 응답의 `x-asx-transport: native-relay` 및 `/api/admin/requests`의 `account`,
`model`, `transport`, `adjustments`를 함께 확인한다. `adjustments: []`는 일반적인 인증·모델
매핑 외에 기록된 보정이 없다는 뜻이다. `null`은 기록되지 않았다는 뜻이지 COMMON이라는 뜻이 아니다.

라우팅별 실패 처리:

- 계정 고정/native relay에 명시 계정으로 보낸 요청은 다른 계정에 재전송하지 않는다.
  계정 고정이 아닌 `[auto]` 요청은 출력 시작 전 한도 거절일 때 다른 적격 계정을 시도할 수 있다.
  native HTTP relay에서는 upstream 429, Devin COMMON에서는 첫 Connect 쿼터 트레일러도 대상이다.
  5xx만으로는 Auto를 전환하지 않으며 이미 전달한 출력을 재생하지 않는다.
- Auto가 아닌 일반 passthrough에는 마지막 시도가 429 또는 500–504를 받으면 COMMON으로 폴백할 수 있다.
  이를 native relay나 Auto의 동작으로 일반화하지 않는다.

일반 upstream 재시도 (`fetchUpstreamWithRetry`):

- 일시적인 네트워크 오류, 408/429/일부 5xx 및 `backend.isRetryable` (ZAI 200+1305 등)을 지수 백오프와 jitter로 재시도할 수 있다. 별도로 401은 credential 갱신 후 재시도할 수 있다.
- `Retry-After` 존중, 상한 30s.
- **415는 fatal** (Devin JSON chat이 여기로 떨어진다 — 재시도해도 안 열린다).
- TTFB 타임아웃만 abort (`ASX_PROXY_TTFB_TIMEOUT_MS`, 기본 300s — Codex CLI의 stream idle timeout과 같다). 헤더가 오면 타이머를 풀어 긴 SSE를 유지.

## 7. 단계

아래는 구현 당시 단계별 계획이다. 현재 분기와 예외는 1–6절이 기준이다.

### Phase 0 — 손실을 테스트로 고정

구현 없이 현재 동작을 계약으로 박는다.

- Claude 메시지에 image / thinking block이 있으면 COMMON에서 사라진다.
- Claude 백엔드는 비-fable에 `thinking: disabled`.
- Codex input_image, Gemini inlineData가 텍스트로 납작해진다.

파일: `src/proxy/adapters/tools.test.ts`에 “current loss” 케이스를 명시적으로 남긴다. 이후 phase가 이 테스트를 뒤집는다.

### Phase 1 — same-schema passthrough

충실도의 대부분. COMMON 타입은 안 건드린다.

- `sameWireFamily()` + rewrite 헬퍼 (모델 id, 헤더, Codex URL)
- `claude→claude`, `codex→codex`, `agy→agy`, `grok→grok` 바디가 thinking/이미지를 유지하는지
- 스트림 바이트 파이프 (툴 누적기 우회)
- Claude `count_tokens` upstream
- 교차 경로는 기존 테스트가 그대로 통과

완료 조건: `asx claude` + Claude 계정에서 에이전트가 보낸 thinking/이미지가 upstream JSON에 그대로 있다.

### Phase 2 — COMMON `parts` (text / image)

교차 경로에서 비전만 살린다.

- `CommonPart` + `CommonMessage.parts`
- `toText`는 fallback. parse는 image part를 채운다
- Claude `image`, Codex `input_image`, Gemini `inlineData`, Chat `image_url` 양방향
- 이미지 없는 백엔드는 drop (테스트로 명시)

### Phase 3 — thinking

- `CommonRequest.thinking`
- `thinking` part + `thinking_delta` 이벤트
- Claude 에이전트가 Claude가 아닐 때만 백엔드 disable
- 교차 경로에서 signature drop, 필요하면 thinking 텍스트도 drop
- 에이전트가 thinking 와이어를 모르면 `thinking_delta` discard

완료 조건: `asx claude` + Codex 계정은 지금처럼 툴 루프가 400 없이 돈다. `asx claude` + Claude 계정은 Phase 1 passthrough로 thinking이 산다.

### Phase 4 — native builtin tool

- `CommonToolDef.native`
- 같은 스키마는 Phase 1에서 이미 원본 tools 배열을 유지
- 교차는 `web_search` 등 매핑이 확인된 kind만. 나머지는 drop
- Codex namespace flatten은 교차에서만

### 명시적 비범위

다음 스프린트로 미룬다. 이 문서의 COMMON을 이유로 열지 않는다.

- Gemini Interactions API, Codex WebSocket / realtime, OpenAI Images / Video API의 COMMON 변환
  (경로 자체는 `docs/INFERENCE_SUPERSET_PLAN.md` 6·7단계로 구현됨: 대응 백엔드 직결만)
- 파일 id / URL fetch로 이미지 하이드
- 프로바이더 쌍별 전용 converter
- CPA식 thinking suffix의 프로바이더별 전체 검증 매트릭스 (문법 `model(level|budget)` 자체는 `src/gateway/model-suffix.ts`로 지원)

## 8. 테스트

| Phase | 테스트 |
|---|---|
| 0 | 현재 손실 스냅샷 (뒤집힐 예정이라고 주석) |
| 1 | same-schema: 원본 바디 필드(thinking, image, tools)가 rewrite 후 존재. 교차 경로 기존 테스트 무회귀 |
| 1 | 파이프 중 클라이언트 disconnect 시 upstream cancel (현행과 동일) |
| 2 | 각 어댑터 image round-trip. 미지원 백엔드 drop |
| 3 | Claude→Claude thinking 재주입(또는 passthrough). Claude→Codex는 thinking 없이 툴 루프 |
| 4 | builtin drop vs 통과. namespace flatten은 교차만 |

위 표는 초기 테스트 계획이다. 현재 라우팅 전환 검증은 `src/gateway/auto-routing.test.ts`의 loopback fixture를, Claude 바이너리 opt-in 테스트는 [아키텍처](../ARCHITECTURE.md#agent-injection-details)를 참고한다.

## 9. 문서 동기화

구현 PR이 해당 phase를 닫을 때:

- 이 문서 상단 상태를 `Phase N 완료`로 옮긴다
- `ARCHITECTURE.md`의 Proxy 절에 same-schema / COMMON 분기와 thinking 제약을 반영한다
- `docs/ADDING_AGENT_OR_PROVIDER.md`에 “same-schema면 passthrough, 아니면 COMMON parts”를 한 줄 넣는다
- `docs/PROVIDER_MATRIX.md` Frontend/Backend 칸에 passthrough 여부를 표시한다
- 바이너리 와이어(Cursor HTTP/2, Devin `connect+proto`)는 JSON 가정으로 되돌리지 않는다
- 실제 라이브 검증을 새로 수행했을 때만 실측 보고서의 결과를 갱신한다. 기존 스냅샷을 현재 버전의 검증으로 인용하지 않는다.

## 10. 하지 않을 대안

**N×N translator.** 와이어가 늘 때마다 쌍이 는다. asx는 어댑터 N개가 맞다.

**COMMON을 원본 JSON blob 주머니로 만들기.** `raw?: unknown`을 메시지에 두면 어댑터가 서로를 알게 된다. part 단위만 표준화한다. builtin `native.raw`는 툴 정의에 한정한다.

**모든 클라이언트를 위한 추가 HTTP 표면.** 제품은 네이티브 하네스 + 이미 연 게이트웨이 엔드포인트다. 새 와이어는 하네스가 실제로 칠 때 연다.
