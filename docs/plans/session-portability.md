# 세션 이식(계정 전환·하네스 간 마이그레이션)과 usage 표시 계획

상태: 1~4단계와 usage 표시 구현됨 (2026-12-11, `src/sessions/`). 아래 "확인된 사실"은 같은 날 이 머신에서 실험한 결과다
(Claude Code 2.1.345, Codex CLI 0.172.0, Grok 2.0.15, agy 1.5.28). 구현 후 검증 결과는 "구현 결과"에 있다.

## 목표

1. `asx sessions`에서 세션을 고른 뒤 `←` `→`로 대상 계정을 바꿔 재개한다 (같은 하네스).
2. 세션을 다른 하네스로 옮겨 이어서 작업한다.
3. usage 표시에서 크레딧 행을 정리한다.

## 확인된 사실

모든 실험은 세션 파일을 직접 만들어 넣고, 대화에 심은 암호어와 도구 결과 값을
재개한 세션이 답하는지로 판정했다. 비대화형(`-p`, `exec`) 재개만 확인했다.

| 실험 | 결과 |
|---|---|
| Claude 세션 JSONL 합성 → `claude --resume` | 성공. `session-owner` 레코드 없이도 열림 |
| Claude 세션에 다른 하네스 도구 이름(`exec_command`)의 `tool_use`/`tool_result` 포함 | 성공. 도구 결과 값까지 답함 |
| Claude 세션을 다른 계정 프로필로 복사해 재개 | 성공 |
| Codex rollout JSONL 합성 → `codex exec resume` | 성공. `session_meta` + `response_item`만으로 열림 |
| Codex rollout에 다른 하네스 도구 이름(`Bash`)의 `function_call`/`function_call_output` 포함 | 성공 |
| Grok 세션 저장소를 복제하고 메시지 목록만 교체 → `grok --resume` | 성공. 다른 하네스 도구 호출·결과 포함 |
| Grok 저장소를 빈 상태에서 새로 생성 | 이력은 읽지만 "소유 기록 없음, 모든 도구 거부" 경고 |
| Grok 문서상 형식(`sessions/<cwd>/<id>/updates.jsonl`)으로 작성 | 실패. "missing its transcript files" |

### 하네스별 저장 형식

| 하네스 | 위치 | 형식 |
|---|---|---|
| claude | `<프로필>/projects/<cwd의 영숫자 외 문자를 '-'로>/<id>.jsonl` | 줄 단위 JSON. `uuid`/`parentUuid` 체인, `sessionId`, `cwd`, `timestamp`, `version`, `message` |
| codex | `<프로필>/sessions/YYYY/MM/DD/rollout-<시각>-<id>.jsonl` | 줄 단위 JSON. `session_meta` 1줄 + `response_item`(`message`, `function_call`, `function_call_output`) |
| grok | `<프로필>/agent-host/sessions/<id>/session.sqlite` + `meta.json` | 내용 주소(SHA-256) blob 저장소. 메시지는 JSON(`role`, `content[]`의 `text`/`tool-call`/`tool-result`), root는 protobuf이고 필드 1이 메시지 해시 목록 |
| agy | `~/.gemini/antigravity-cli/conversations/<id>.db` | SQLite + 비공개 protobuf. 암호화는 아님 |

Grok은 `agent-host/projects/<프로젝트>/agent-transcripts/<id>/<id>.jsonl`에 텍스트 사본도 남긴다
(도구 결과는 빠져 있음).

### 넘길 수 없는 것

- 추론 상태: Claude `thinking`(서명), Codex `reasoning`(암호화), Grok `reasoning`(서명). 버린다.
- 암호화된 압축 상태. 요약 텍스트만 옮긴다.
- 도구는 이력으로만 남는다. 대상 하네스에 같은 도구가 없으므로 다시 실행할 수는 없다.

## 구조

```
<하네스 A 세션> → decoder A → 표준 형식 → encoder B → <하네스 B 세션>
```

- 표준 형식: 세션 메타(cwd, 시작 시각, 원본 하네스·세션 ID, 제목)와 이벤트 목록.
  이벤트는 `message`(user/assistant 텍스트), `tool_call`(id, 이름, 입력),
  `tool_result`(id, 텍스트, 오류 여부), `compaction`(요약 텍스트).
  추론과 그 밖의 하네스 전용 레코드는 버리고 개수만 센다.
- 텍스트 encoder: 표준 형식을 인계 문서로 렌더링해 새 세션의 첫 프롬프트로 넣는다.
  네이티브 encoder가 없거나 검증에 실패한 대상의 대체 경로다.
- 같은 하네스의 계정 전환: claude는 변환 없이 세션 파일을 대상 프로필의 같은 경로로 복사한다
  (같은 세션 ID, 이미 복사본이 있으면 덮어쓰지 않고 그 복사본을 재개). codex·grok은 변환본을 만든다.
  codex는 암호화된 추론 레코드가 다른 계정에서 통하는지 확인하지 못했고, grok은 템플릿이 필요하기 때문이다.
- 도구 호출 ID는 표준 형식에서 `[a-zA-Z0-9_-]{1,64}`로 정규화한다 (grok의 ID는 Claude의 문자 규칙과
  Codex의 길이 제한에 걸린다).

| 하네스 | decoder | encoder |
|---|---|---|
| claude | JSONL (인덱서 파서 확장) | JSONL 합성 |
| codex | rollout JSONL (인덱서 파서 확장) | rollout JSONL 합성 |
| grok | sqlite blob의 JSON 메시지 | 템플릿 방식: 대상 계정에서 grok이 만든 빈 세션을 틀로 삼아 메시지 목록만 교체 |
| agy | protobuf 텍스트 추출 (부정확) | 텍스트 encoder만 |
| devin, pi | 미확인 | 텍스트 encoder만 |

### 호환성 방침

- encoder는 재개에 필요한 최소 필드만 쓴다.
- 변환 직후 대상 파일을 다시 decoder로 읽어 이벤트 순서·ID·텍스트 길이가 맞는지 검증하고, 실패하면 만든 파일을
  지우고 텍스트 encoder로 대체한다.
- 하네스 버전이 바뀌면 깨질 수 있다. 위 실험과 같은 왕복 테스트(암호어 회수)를 스크립트로 두고
  하네스 업데이트 후 돌린다.
- 원본 세션은 수정하지 않는다. 변환본은 새 세션 ID로 만든다.

### 참고한 것과 참고하지 않은 것

- casr(`Dicklesworthstone/cross_agent_session_resumer`)는 사용·포팅·참조하지 않는다.
  라이선스가 Anthropic·OpenAI에 대한 제공과 분석을 금지하고 파생물에 같은 조항을 요구한다.
- 구조와 Grok·agy 형식은 MIT 라이선스인 `xhluca/session-migrate`의 문서를 참고했다.
  이 프로젝트의 Grok 어댑터는 1.0.5의 `updates.jsonl` 형식 기준이라 현재 Grok 2.x 저장소에는 맞지 않고,
  agy writer는 1.1.16·1.4.12 바이너리에 고정돼 있다.
- Grok에는 다른 에이전트 세션을 읽어 인계 요약을 만드는 번들 스킬(`resume-claude`, `resume-codex`,
  `resume-cursor`, `resume-grok`)이 있다. 리더는 `CLAUDE_CONFIG_DIR`, `CODEX_HOME`을 따른다.
  Codex에는 Claude 세션을 가져오는 공식 `/import`가 있으나 `$HOME/.claude`만 읽는다.

## 단계

1. 표준 형식과 claude·codex decoder/encoder, 텍스트 encoder. 왕복 테스트 스크립트.
2. `asx sessions`에서 `←` `→`로 대상 계정 선택(같은 하네스는 복사 후 재개), Tab으로 대상 하네스 선택.
3. grok decoder와 템플릿 방식 encoder.
4. agy 등 나머지는 텍스트 encoder로만 지원. 네이티브 지원은 형식을 확인한 뒤 판단한다.

## 구현 결과

| 파일 | 역할 |
|---|---|
| `src/sessions/model.ts` | 표준 형식, 정규화(`normalizeEvents`), 왕복 검증용 서명 |
| `src/sessions/claude.ts`, `codex.ts`, `grok.ts` | 하네스별 decoder/encoder |
| `src/sessions/handoff.ts` | 텍스트 encoder (최근 항목 우선, 60,000자 한도) |
| `src/sessions/transfer.ts` | 대상 결정, 변환·검증·대체, 재개 |

사용: `asx sessions` 또는 `asx ss`에서 `←`/`→`로 하네스와 계정을 고르고 `m`으로 모드를 바꾼 뒤 Enter. 비대화형은
`asx sessions --resume <id> --to <account>`.

암호어와 도구 결과 값을 심은 실제 세션(도구 호출 1회 포함)을 변환한 뒤 비대화형으로 재개해 두 값을
회수하는 방식으로 확인했다.

| 원본 → 대상 | 결과 |
|---|---|
| claude → codex, codex → claude | 회수됨 |
| claude → grok, codex → grok | 회수됨 |
| grok → claude, grok → codex | 회수됨 |
| claude → claude 다른 계정 (파일 복사, thinking 블록 포함) | 회수됨 |
| claude → agy (텍스트 인계) | 인계 문서 생성까지 확인. agy 실행은 확인하지 못함 |

`asx sessions` 색인에 grok 세션(`agent-host/projects/*/agent-transcripts`)이 추가됐고, 파일이 사라진
세션은 색인에서 빠진다. grok으로 변환한 세션은 grok이 transcript 파일을 쓰기 전까지 색인에 나타나지 않는다.

## 미확인 사항

- codex·grok의 다른 계정으로의 전환 (쓸 수 있는 계정이 하나뿐이었다).
- agy·devin·pi에서의 텍스트 인계 실행. pi는 설치돼 있지 않아 초기 프롬프트 인자 형식도 확인하지 못했다.
- grok 변환 세션을 열면 "this session's model wasn't recorded" 안내가 나온다. 동작에는 영향이 없었다.

- 대화형 화면에서 합성 세션의 이력이 어떻게 보이는지.
- 긴 세션, 이미지, 압축된 세션의 변환.
- Grok 템플릿의 root protobuf에서 메시지 목록 외 필드(턴 정보 등)를 그대로 둔 영향.
- devin, pi의 저장 형식.

## usage 표시

- 크레딧(codex `credits $…`, claude `Extra $…`)은 한도 대비 사용률이 아니라 금액이므로
  차트(막대)로 표현하지 않는다. 금액 텍스트로만 보여 준다.
- 크레딧이 0이면 표시하지 않는다.
