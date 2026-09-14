# Pi (`pi`)

Frontend only. Pi는 자체 LLM 구독이 아니라 **여러 제공자 키를 담는 컨테이너**다. ASX는 Pi를 업스트림으로 호출하지 않는다.

## 왜 이렇게 구현했나

- Pi coding agent(`pi.dev`)는 `models.json` custom provider `api: "openai-completions"`로 Chat Completions를 친다. **grok agent 어댑터를 그대로 재사용**한다. Pi 전용 parse/format을 만들지 않는다.
- 백엔드 어댑터가 없다 (`pickBackend('pi')` 없음). 모델 피커에 나오는 것은 선택된 **다른** 계정(claude/codex/grok/…)의 가상 모델이다.
- 비대화형 `pi login`이 없다. TUI `/login`만 있다. vault에서 `getLoginCommand()`가 `null`이면 `resolveVaultLoginPlan`이 unsupported. 흐름은 `asx vault shell` → `/login` → `asx login pi`로 capture, 또는 `PI_AUTH_JSON` 붙여넣기.
- usage/quota API가 없다. 계정 레이블(`anthropic+openai` 등 auth.json 키 목록)만 보여 준다.

## Credential / login

| | |
|---|---|
| 소스 | **vault-only**: `PI_AUTH_JSON`으로 컨테이너에 주입한 멀티-프로바이더 맵 (host `~/.pi`는 읽지 않음) |
| 형태 | 멀티 프로바이더 맵. email 필드가 있으면 user info |
| 로그인 | 없음 (vault shell TUI 또는 `PI_AUTH_JSON`) |
| Usage | 미구현 |

구현: `src/providers/pi.ts`.

## Vault

설치는 npm `@earendil-works/pi-coding-agent` (`HARNESS_RECIPES.pi`). 로그인 exec는 없다. 바이너리만 확보한 뒤 사용자가 vault shell에서 TUI 로그인을 끝낸다.

기본 credential 경로는 `getProviderCredPath` default: `/home/<u>/.pi/credentials.json` — `asx login pi`가 `PI_AUTH_JSON`을 그곳에 직접 기록한다.

## Inference wire

**Agent (`asx pi`)**

- Injection: `PI_CODING_AGENT_DIR`에 `models.json` (asx-proxy provider + 가상 모델), `settings.json` (`defaultProvider`/`defaultModel`, `defaultProjectTrust: "always"`), 빈 `auth.json`
- 요청: `POST /v1/chat/completions` → grokAgent
- 패밀리 `chat-completions` — 백엔드가 grok/zai면 passthrough

## COMMON / passthrough

Pi→grok/zai passthrough. Pi→claude/codex는 COMMON.

## 파일

- `src/providers/pi.ts`
- `src/proxy/adapters/grok.ts` (`pi: grokAgent`)
- `src/proxy/inject.ts` (pi 케이스)
