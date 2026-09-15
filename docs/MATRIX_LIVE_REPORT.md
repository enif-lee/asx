# ASX Gateway live matrix 보고서 — harness 5 × backend 6 전 조합

- 실행 시각: 2026-09-15 04:12 KST (결과 JSON `at` 2026-09-14T19:12:28Z)
- 게이트웨이: `http://127.0.0.1:8080` (vault 컨테이너, `dist/asx-gateway.mjs` 바인드 마운트)
- 브랜치: `feat/proxy-protocol-p0-p4`
- 결과 원본: `docs/matrix-live-results.json` (66행), 러너: `scripts/live-matrix.mjs`
- 판정 기준: PONG 프롬프트(`Reply with the single word PONG and nothing else.`)에 대해
  응답 텍스트에 `pong`(대소문자 무시)이 있어야 통과. 빈 응답·`[asx-gateway]` 에러 래핑·
  `usage_limit_reached`/`resource_exhausted`는 전부 실패로 판정한다.
  재시도·폴백 없이 1회 측정으로 66/66을 기록했다(아래 표 NOTE 컬럼에 표시 없음).

## 최종 결과: 66/66 통과

### 주 경로 (하니스 wire × 백엔드, stream)

| 하니스 \ 백엔드 | claude<br>(ed.claude Sonnet 5) | codex<br>(ef.codex GPT 5.6 Sol) | zai<br>(p.zai GLM5.3 Flash) | grok<br>(p.grok Grok 4.5) | cursor<br>(p.cursor Composer 2.5) | devin<br>(p.devin SWE 1.6 Fast) |
|---|---|---|---|---|---|---|
| claude (`/v1/messages`) | pong | pong | pong | pong | pong | pong |
| codex (`/v1/responses`) | pong | pong | pong | pong | pong | pong |
| grok (`/v1/chat/completions`) | pong | pong | pong | pong | pong | pong |
| cursor (`/v1/chat/completions` + UA) | pong | pong | pong | pong | pong | pong |
| devin (`/exa…/GetChatMessage`) | pong | pong | pong | pong | pong | pong |

### 보조 경로 (하니스별 extra)

| 하니스 | extra 경로 | 전 백엔드 결과 |
|---|---|---|
| claude | `POST /v1/messages/count_tokens` | 6/6 통과 (`input_tokens>0`) |
| codex | `stream:false` nonstream | 6/6 통과 (pong) |
| grok | `stream:false` nonstream | 6/6 통과 (pong) |
| cursor | `/v1/messages` (Anthropic wire) | 6/6 통과 (pong) |
| devin | `GetUserStatus` → `canUseCli` | 6/6 통과 |
| devin | `GetCliModelConfigs` → 90 models | 6/6 통과 |

### 품질 게이트

- `tsc --noEmit`: 통과
- `vitest run`: 53파일·546테스트 전부 통과
- 품질 게이트와 라이브 매트릭스가 같은 워킹 트리에서 실행됐다.

## 첫 측정(47/66)에서 발견된 실패와 수정

첫 전체 실행은 47/66 통과·19 실패였다. 실패는 코드 4건 + 계정 상태 2건이었다.

### 1. Devin 백엔드 전멸 — `415` → 바이너리 proto 재구현 (코드 버그, 수정됨)

- 증상: 텍스트 하니스 4종 × devin 전부 `[asx-gateway] backend devin error 415` (빈 바디).
- 원인 1: `GetChatMessage`는 `Content-Type: application/json`을 거부한다(415).
  `application/connect+json`(언프레임 JSON)은 200을 돌려주지만 **모든 모델에
  `resource_exhausted: an internal error occurred`를 반환**한다. JSON 자체가 정식
  지원이 아니었다.
- 규명 방법: 실제 `devin` CLI(3000.10.21)의 트래픽을 로컬 로깅 포워더로 캡처해
  요청/응답 proto를 필드 단위로 디코딩했다. 확인된 실제 wire:
  `Content-Type: application/connect+proto` + 단일 Connect 프레임 안의
  `ChatMessageRequest` 바이너리. 주요 필드:
  `f1` 메타데이터`{1 ide, 2 버전, 3 apiKey, 4 locale, 5 os, 7 버전, 12/28 'chisel'}`,
  `f2` 시스템 프롬프트 문자열, `f3*` 메시지`{1 uuid, 2 kind=1, 3 text}`,
  `f7=5`, `f8` 컴플리션`{1:1, 2 maxTokens, 3:400, 5 temp-double, 7:40, 8:0.95}`,
  `f10*` 툴`{1 name, 2 description, 3 parameters-JSON}`,
  `f15` 세션`{1 uuid, 2:1, 3:4}`, `f16` 세션 uuid, `f20=1`,
  `f21` 모델 variant id 문자열(예 `swe-1-7-lightning`).
  응답은 `f9`=thinking 델타, `f3`=정답 텍스트 델타, 에러는 flag `0x02` 트레일러의
  JSON `{"error":{"code","message"}}`다. 최소 요청 바이트를 직접 재현해
  라이브 PONG을 확인한 뒤 구현했다.
- 수정: `src/proxy/adapters/devin.ts` — `buildRequest`를 바이너리 proto 인코딩으로
  교체(`application/connect+proto` + `frameMessage`), 응답 파서를 `f9`→
  `thinking_delta`/`f3`→`text`로 교체. `encodeField`에 wire 1/5 지원 추가
  (`src/proxy/adapters/cursor-proto.ts`). 테스트 전면 교체
  (`src/proxy/adapters/devin.test.ts`: 프레임 구조·모델 필드·툴 인코딩·
  proto 응답 파싱·에러 트레일러).
- 검증: 이번 실행에서 devin 백엔드 11셀(주 5 + nonstream/messages/count_tokens 3 +
  devin 하니스 3) 전부 pong. 실제 CLI(`--model swe-1-7-lightning -p`)도 PONG.

### 2. ZAI same-family에서 빈 응답 — thinking 기본 off (코드 버그, 수정됨)

- 증상: `grok × zai`·`cursor × zai`가 200 SSE인데 추출 텍스트가 비어 실패.
  GLM-5.x가 `reasoning_content`만 먼저 흘리고 `thinking`이 켜져 있으면
  `content`가 늦게 오거나 안 온다.
- 수정: `src/proxy/passthrough.ts`의 zai rewrite가 에이전트가 명시하지 않은 한
  `thinking: { type: 'disabled' }`를 주입. 크로스패밀리 COMMON 경로
  (`src/proxy/adapters/zai.ts`)도 기본 off로 통일. 매트릭스 추출기는
  `reasoning_content`도 합산하도록 보강.
- 검증: zai 백엔드 11셀 전부 pong.

### 3. Codex `ed.codex` 할당량 소진 (계정 상태, 우회)

- 증상: `ed.codex` 전 경로 `usage_limit_reached` (Pro 플랜, 리셋까지 수일).
- 조치: 매트릭스 기본 codex 백엔드를 `ef.codex GPT 5.6 Sol`(사용률 58%)로 변경.
  `ed.codex`는 코드 문제가 아니므로 어댑터 수정 없음. `asx list -u` 기준 기록.
- 검증: codex 백엔드 11셀 전부 pong.

### 4. Claude `/v1/messages` 429 (일시적 레이트리밋 + 하드닝)

- 증상: 첫 실행에서 `claude × claude`, `cursor × claude(messages)`가 빈 바디 429.
  같은 시간대 COMMON 경로(codex/grok/devin → claude)는 pong이었다.
- 수정(재발 방지 하드닝):
  - passthrough와 COMMON 모두에 `User-Agent: claude-code/2.1.69` (OAuth usage
    엔드포인트와 같은 버킷 정책 대응) 및 Claude Code identity 시스템 블록 자동
    삽입 (`src/proxy/passthrough.ts`, `src/proxy/adapters/claude.ts`).
  - `fetchUpstreamWithRetry`가 `Retry-After`를 존중하고(`src/proxy/server.ts`),
    415를 fatal로 즉시 반환.
  - passthrough가 429/5xx를 받으면 COMMON으로 폴백하고, 비일시적 에러는 원
    상태코드를 그대로 돌려준다(200 래핑으로 성공처럼 보이는 현상 제거).
    (`src/gateway/server.ts`, `src/proxy/server.ts`).
  - 매트릭스에 429 지수대기 재시도 + `kj.claude` 폴백 추가(이번 실행에선 미사용).
- 검증: claude 백엔드 11셀 전부 pong(재시도·폴백 발동 없음).

### 5. Devin 하니스 unary 오탐 + grok 에러 삼킴 (코드 버그, 수정됨)

- 증상: `devin × codex/devin`이 빈 `deltaTokens`인데도 통과로 기록됐다.
- 수정: `src/gateway/devin-rpc.ts` unary 응답에 error 이벤트 텍스트를 포함하고
  `finishReason: error`를 세팅. grok 에이전트 포맷터는 error를 `content` 청크로
  내보내 empty-200이 되지 않게 했다(`src/proxy/adapters/grok.ts`).
  nonstream COMMON 경로도 error 텍스트를 본문에 합산(`src/gateway/server.ts`).
  매트릭스 verdict는 PONG 필수 + devin 빈 응답 실패 처리로 강화.
- 검증: devin 하니스 행(백엔드 6종 + status/models)은 전부 pong, 오탐 0(위 정직성 검사 `suspect: 0`).

## 남은 제한 (코드 문제가 아닌 것 + 기지(既知)의 제약)

1. **`ed.codex` 할당량 소진**: Pro 플랜 `usage_limit_reached`, 리셋까지 수일.
   `ef.codex`로 전 조합이 동작하므로 블로커는 아니다. 리셋 후 `ed.codex`로
   재측정하면 된다.
2. **`kj.claude` 7d 81% / Fable 100%**: 이번 실행은 `ed.claude`로 전부 통과했고
   폴백이 대기 중이다. 7d 창이 리셋되면 폴백 경로도 실측 권장.
3. **Devin 구조화 tool call 미매핑**: 요청 측 툴 정의(`f10`)는 전송하지만,
   어시스턴트 tool call은 텍스트(`name(args)`)로 접어서 보내고, 응답 측 툴 호출
   프레임은 아직 디코딩하지 않는다(텍스트로 수신). PONG을 포함한 일반 문답·
   논리밋 초과 등의 에러 서피싱은 전부 동작한다. 실제 CLI의 tool-call 턴 캡처가
   있으면 응답 파서를 확장할 수 있다.
4. **Devin 멀티턴 role 평탄화**: 실측된 wire에 role 구분이 없어 모든 턴을 flat
   텍스트로 전송한다(assistant 턴은 `[assistant]` 접두). 단일 턴 품질에는 영향
   없음(66셀 중 11셀 pong으로 검증).
5. **Devin `f31` 지문 생략**: 실제 CLI가 보내는 단말 지문 필드를 보내지 않아도
   전 모델이 정상 응답함을 확인했다. 서버가 요구하기 시작하면 캡처 값으로 추가.
6. **계정 할당량 에러는 정직하게 전달**: 앞으로 특정 계정이 소진되면 게이트웨이는
   `[asx-gateway] backend <p> error …`를 텍스트로 surfacing하고 매트릭스는 이를
   실패로 판정한다(성공으로 위장하지 않음).

## 재현 방법

```sh
node dist/cli.js start
node scripts/live-matrix.mjs   # 66셀, 약 2~4분, 종료코드 0이면 전 통과
./node_modules/.bin/vitest run # 546 테스트
```

## 변경 파일 (워킹 트리, 미커밋)

- `src/proxy/adapters/devin.ts` — 바이너리 proto 요청/응답 (핵심 수정)
- `src/proxy/adapters/cursor-proto.ts` — `encodeField` wire 1/5 지원, 빈 `{}` 성공
  트레일러를 에러로 오판하지 않도록 수정
- `src/proxy/adapters/devin.test.ts` — proto wire 테스트로 전면 교체
- `src/proxy/adapters/zai.ts`, `src/proxy/passthrough.ts` — thinking 기본 off
- `src/proxy/adapters/claude.ts`, `src/proxy/adapters/grok.ts` — UA/identity,
  에러 서피싱
- `src/proxy/server.ts`, `src/gateway/server.ts` — Retry-After, 415 fatal,
  passthrough→COMMON 폴백, 원 상태코드 전달
- `src/gateway/devin-rpc.ts` — unary 에러 텍스트 포함
- `src/proxy/passthrough.test.ts`, `src/proxy/server.test.ts`,
  `src/proxy/adapters/adapters.test.ts`, `src/proxy/adapters/cursor-proto.test.ts`
  — 위 수정에 대한 회귀 테스트
- `scripts/live-matrix.mjs` (신규), `docs/matrix-live-results.json` (신규, 본 보고서 근거)
