# Native tool call 표준

> 구현: `src/proxy/native-tools.ts`. 하네스 선언 캡처: `src/proxy/__fixtures__/harness-tools.json` (Claude Code 2.1.280, Codex 0.155.0, Grok 1.0.34, Devin 3000.10.31).

프록시를 지나가는 "native" 툴은 두 종류다. 둘 다 이 모듈의 규칙 하나로 처리한다. 어댑터별 특수 처리를 새로 만들지 않는다.

| 종류 | 예 | 문제 | 처리 |
|---|---|---|---|
| **백엔드 native op** | Cursor `agent.v1` exec op (`shell`, `read_file`, `grep`, `ls`, `write_file`, ...) | 업스트림 모델이 선언과 무관하게 자기 내장 클라이언트 툴을 호출한다 | 정규 op로 디코드 → 하네스가 선언한 툴 호출로 변환 → 결과를 op의 typed result로 되돌림 |
| **에이전트 native 툴 정의** | Anthropic `bash_*`/`text_editor_*`, Codex custom `apply_patch`, `web_search`, Gemini `google_search` | 한 와이어의 고유 스키마라 다른 백엔드에 그대로 못 보낸다 | 같은 family 백엔드는 raw replay, 나머지는 `crossWireTools`로 function 형태로 바꾸거나 drop |

## 1. 정규 op (`NativeCall`)

| op | 인자 |
|---|---|
| `shell` | `command`, `cwd?`, `timeoutMs?`, `description?` |
| `read` | `path`, `offset?` (1부터 시작, 음수 = 끝에서 N줄), `limit?` |
| `write` | `path`, `content` (파일 전체) |
| `delete` | `path` |
| `grep` | `pattern`, `path?`, `glob?`, `mode?` (`content`/`files_with_matches`/`count`), `caseInsensitive?`, `before?`/`after?`/`context?`, `type?`, `headLimit?`, `multiline?` |
| `ls` | `path` |
| `fetch` | `url` |

edit op는 없다. Cursor는 편집 결과를 `write_file`(파일 전체)로 보낸다. `pattern` 없는 grep은 파일 검색이다 — Cursor glob 툴이 grep op에 `{path, glob, output_mode: files_with_matches}`만 실어 보낸다 (라이브 확인). `rg --files --glob`으로 실행한다.

## 2. 하네스 바인딩 (`planNativeCall`)

하네스는 **실행한 CLI가 아니라 요청이 선언한 툴 이름 + 파라미터 키**로 인식한다. 그래서 새 하네스도 같은 모양의 툴을 선언하면 자동으로 붙는다.

전용 툴이 있으면 그것을 쓰고, 없으면 하네스의 shell 툴에서 생성한 명령으로 실행한다.

| op | Claude Code | Codex | Grok | Devin | Pi / Gemini (heuristic) |
|---|---|---|---|---|---|
| shell | `Bash` (`cd` 접두, timeout ms, 최대 600s) | `exec_command` (`workdir`, `yield_time_ms` 30000) | `run_terminal_command` (필수 `description` 채움) | `exec` (`workdir`) | `bash` / `run_shell_command` |
| read | `Read` | shell `cat`/`sed -n`/`tail` | `read_file` (`target_file`) | `read` | `read` / `read_file` (Gemini `absolute_path`는 0부터 시작하는 offset) |
| write | `Write` | `apply_patch` `*** Add File` (덮어씀) | `write` | `write` | `write` / `write_file` |
| delete | shell | shell | shell | shell | shell |
| grep | shell `rg` | shell `rg` | shell `rg` | shell `rg` | shell `rg` |
| ls | shell `ls -1Ap` | shell | shell | shell | shell |
| fetch | `WebFetch` (필수 `prompt` 채움) | shell `curl` | shell `curl` | `webfetch` | shell `curl` |

grep/ls/delete는 Grok·Devin에 전용 툴이 있어도 shell을 쓴다. 전용 툴의 출력 형식이 하네스마다 달라서 typed result로 되돌릴 때 파싱이 불안정하다. `grepCommand`/`lsCommand`는 파서(`parseRgOutput`/`parseLsOutput`)가 아는 출력만 만든다.

- write fallback은 base64로 쓴다 (따옴표·`$`·백틱·마지막 개행 유무가 그대로 보존됨).
- delete는 파일이 없으면 exit 3 → `file_not_found`.
- rg exit 1(매치 없음)은 빈 success다. error가 아니다.

## 3. 결과 디코딩 (`decodeNativeResult`)

| 하네스 프레이밍 | 처리 |
|---|---|
| Codex unified exec `Chunk ID / Wall time / Process exited with code N / Original token count / Output:` | 헤더 제거, exit code 추출 |
| Claude Code 실패 `Exit code N` | 첫 줄 제거, exit code 추출 |
| Codex legacy shell JSON `{output, metadata.exit_code}` | 언랩 |
| read 툴 줄번호 거터 (`     1\t`, `1→`, `1\|`, `L1:`) | 모든 줄이 같은 거터일 때만 제거 |
| `<system-reminder>…</system-reminder>` | 제거 |

exit code를 알 수 없으면 `isError ? 1 : 0`.

## 4. Cursor 백엔드 적용

`CursorRun.handlePayload`의 exec 메시지 처리 순서:

1. `request_context` handshake
2. MCP 툴 호출 (선언 툴) → downstream, 결과는 `mcp_result`
3. `subagent` → `SubagentError`
4. **native op + 바인딩 있음** → `asxn_<exec_id>` id의 synthetic MCP call로 downstream에 보냄. 결과가 오면 `buildNativeResultFrames`가 op의 typed result를 만들고 CLI처럼 `stream_close{id}`를 붙인다. `shell_stream`(14)은 `start → stdout → exit` 이벤트로 답한다.
5. **`mcp_state`** → 선언 툴을 가진 서버 `asx` 하나로 success 응답 (모델이 MCP 상태를 반복 조회하는 루프 방지)
6. 바인딩 없음 → 기존대로 typed `rejected`/`error` decline (run당 6회 cap)

결과 스키마는 `cursor-agent` 2026.09.15 번들의 descriptor에서 뽑았다: `ShellSuccess/Failure {1 command, 2 working_directory, 3 exit_code, 5 stdout, 6 stderr}`, `ReadSuccess {1 path, 2 content, 3 total_lines, 4 file_size, 8 range_applied}`, `GrepSuccess {1 pattern, 2 path, 3 output_mode, 4 workspace_results: map<string, GrepUnionResult>}`, `LsDirectoryTreeNode`, `WriteSuccess`, `DeleteSuccess`, `FetchSuccess`, `McpStateSuccess`.

사용자에게 보이던 `[cursor] native tool '…' is not available` 텍스트는 없앴다. 모델만 decline 사유를 읽는다.

## 5. Cross-wire 툴 정의 (`crossWireTools`)

| `native.kind` | 같은 family 백엔드 | 다른 백엔드 |
|---|---|---|
| (없음, 일반 function) | 그대로 | 그대로 |
| `codex_custom` (`apply_patch`) | codex: raw custom | `{input: string}` function. codex 에이전트가 `custom_tool_call`로 되돌림 |
| `anthropic_builtin` `bash_*` | claude: raw | 공개 입력 스키마 `{command, restart}` function |
| `anthropic_builtin` `text_editor_*` | claude: raw | 공개 입력 스키마 `{command, path, file_text, old_str, new_str, insert_line, view_range}` |
| `anthropic_builtin` 기타 (`computer_*` 등) | claude: raw | drop |
| `web_search` | claude/codex/agy 각자 와이어의 search | grok은 xAI Responses를 사용한다. Z.AI 전용 검색은 Coding Plan MCP에서 실행한다. 결과는 COMMON `web_search` 이벤트와 에이전트의 검색 블록으로 변환한다. 지원하지 않는 선택적 검색 도구는 drop |
| `codex_builtin` (`tool_search` 등) / `gemini_builtin` | 각자 raw | drop |

### 전용 WebSearch와 계정 정책

일반 추론이 선택적 검색 도구를 제공할 때의 변환과, 검색 자체를 요청하는 호출은 다르다.
관리되는 Claude Code의 별도 WebSearch는 현재 대화에서 선택한 모델의 계정 또는 Auto 풀을
따른다. 게이트웨이는 강제 서버 검색과 식별 가능한 Claude Code WebSearch 보조 요청에 대해
선택된 계정이 Claude·Codex·Grok·Z.AI인지 검사한다. 선택된 백엔드가 검색을 지원하지 않거나 교차 변환에서 검색 필터·한도를 보존할 수
없으면 게이트웨이는 HTTP 400을 반환한다. 검색을 위해 별도 계정으로 바꾸거나 빈 검색 결과로
성공 처리하지 않는다. Auto의 한도에 따른 전환은 [Auto 정책](../ARCHITECTURE.md#auto-routing)을
따른다. Codex의 별도 `/alpha/search`는 Codex 계정에서는 검색 모드를 유지하고,
Z.AI 계정에서는 `cached` 요청도
[라이브 텍스트 검색](./providers/zai.md#websearch-in-claude-code-and-codex)으로 실행한다.

이전에는 chat/agy/claude 백엔드가 `native`가 붙은 툴을 모두 버려서 **Codex → Claude/Grok/Z.AI/Gemini 백엔드에서 `apply_patch`가 사라졌다**. Devin/Cursor는 반대로 `web_search`를 가짜 function으로 보냈다. 둘 다 이 규칙으로 고쳤다.

## 6. 인자 이름 보정 (`repairToolArguments`)

백엔드 모델은 자기 클라이언트 툴의 인자 이름을 하네스 스키마에도 그대로 쓴다. Cursor Composer는 Codex `exec_command`에 필수 `cmd` 대신 `command`를 보내서 Codex가 `missing field cmd`로 거절하고 몇 라운드를 낭비했다 (라이브 확인).

프록시가 스트림의 tool call을 완성하는 `toolAccumulator(common.tools)`에서 보정한다. 모든 백엔드에 적용된다. 규칙:

- 스키마에 없는 키만 대상이다. 같은 alias 그룹에서 선언은 됐지만 args에 없는 키로 rename한다.
- 그룹: `cmd/command`, `workdir/cwd/working_directory/directory`, `file_path/path/target_file/absolute_path/filePath`, `content/contents/file_text`, `old_string/old_str`, `new_string/new_str`.
- 선언된 키, 스키마 없는 툴, JSON이 아닌 args는 건드리지 않는다.

## 7. 새 하네스 / 백엔드 추가 시

- **하네스**: 캡처를 `__fixtures__/harness-tools.json`에 추가하고 `native-tools.test.ts`의 바인딩 표에 기대값을 넣는다. 툴 이름이 표에 없으면 `SHELL_BINDINGS` / `READ_NAMES` / `WRITE_NAMES` / `FETCH_NAMES`에 추가한다.
- **native op가 있는 백엔드**: exec op → `NativeCall` 디코더와 `NativeOutcome` → typed result 인코더만 만든다. 바인딩과 디코딩은 공유한다.
- **새 builtin kind**: 같은 family에서는 raw replay. 공개 입력 스키마가 있으면 `crossWireFunctionTool`에 추가하고, 없으면 drop한다.

캡처 방법: 하네스를 요청 본문을 덤프하는 로컬 서버로 향하게 한다 (Claude `ANTHROPIC_BASE_URL`, Codex `model_providers.*.base_url`, Grok/Devin은 `injectProxyEndpoint`). Devin은 `handleDevinRpc`로 handshake RPC에 응답해야 `GetChatMessage`까지 간다.

## 8. 교차 와이어 세부 규칙 (장기 세션)

| 항목 | 규칙 |
|---|---|
| `tool_choice` | 에이전트가 COMMON(`auto`/`none`/`required`/`{type:'tool',name}`)으로 정규화하고, 백엔드가 자기 와이어로 렌더링(`src/proxy/tool-choice.ts`). 강제 tool use를 거부하는 Claude 모델은 한 번 `auto`로 재시도하고 기억 |
| 도구 스키마 | Claude `input_schema` 최상위 `oneOf/anyOf/allOf`는 하나의 object로 병합(`claudeInputSchema`) |
| 도구 결과 이미지 | chat·Responses 와이어는 도구 결과에 이미지를 못 담으므로, 연속된 도구 결과 뒤에 이미지 user 메시지를 붙임 |
| 이름 없는 도구 호출 | 디스패치 전에 히스토리에서 제거(결과도 함께) |
| call id | 없으면 `call_asx_<n>`을 만들고 결과를 순서대로 짝지음(Codex 백엔드) |
| 컨텍스트 초과 | 업스트림의 초과 오류를 하네스가 compact하는 문구로 바꿈(Claude `prompt is too long`, Codex `context_length_exceeded`) |
| 업스트림 오류 | 클라이언트 와이어의 오류 상태와 본문(429/5xx는 재시도 가능)으로 응답. 스트림 중간 오류는 Anthropic `error` / Responses `response.failed` 프레임 |
| 전송 | 업스트림은 HTTP/1.1 keep-alive(undici HTTP/2는 큰 요청 본문에서 멈춤, `ASX_PROXY_ENABLE_H2=1`로 선택) |
