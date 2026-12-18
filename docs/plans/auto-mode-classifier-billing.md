# Auto mode classifier billing pass-through

> Historical implementation plan. See the [current Claude notes](../providers/claude.md) for transport and permissions. Claude permission `auto` is separate from [ASX model Auto routing](../../ARCHITECTURE.md#auto-routing).

Make the ASX gateway eligible for Claude Code's no-charge auto mode classifier when the upstream is Anthropic. Claude Code 2.1.278+ sends the check on the normal Messages request and latches the session back to billed local classification if the result never comes back.

Spec: <https://code.claude.com/docs/en/auto-mode-classifier-billing> and the feature pass-through section of <https://code.claude.com/docs/en/llm-gateway-protocol>.

The notice that names `127.0.0.1:8080` is the gateway (`src/gateway/server.ts`, `ASX_GATEWAY_PORT` default 8080).

## What Claude Code actually checks

Verified against the 2.1.281 binary, not just the docs.

Request, attached to an ordinary `POST /v1/messages`:

- Header `anthropic-beta` includes `auto-mode-classifier-2026-07-16` and `dangerous-tool-use-2026-09-03` (the set grows; do not allowlist).
- Body field, present only when auto mode wants a server check:

```json
"safeguards": [{ "type": "dangerous_tool_use", "classifier_context": "<opaque>" }]
```

Response: `safeguard_results` on the SSE `message_delta` **delta** (`"safeguard_results" in delta`). The client parser `jYn` also reads a top-level `safeguard_results` on the message object. Verdicts are keyed by tool-use id, so those ids must not be rewritten.

If a completed response has no `safeguard_results`, Claude Code logs `tengu_server_classifier_no_result_latched` and classifies locally for the rest of that session. A 400 while `dangerous-tool-use` / `safeguards` is on the request also disables the beta for the conversation. Status and the upstream error text have to survive.

## What already works

Same-family passthrough (`rewritePassthrough` → `rewriteClaude` in `src/proxy/passthrough.ts`):

- The body is spread through. `safeguards` survives. `stripClaudeThinkingForForcedTools` only deletes `thinking` and `output_config.effort`.
- Agent `anthropic-beta` values are merged with `claude-code-20250219` and `oauth-2025-04-20`.
- `pipeUpstreamResponse` copies SSE bytes unchanged, so `message_delta.delta.safeguard_results` survives.
- A non-OK passthrough response is written back as the raw upstream body (`gateway/server.ts` around the passthrough `errText` branch).

Do not change that path except to share the beta-merge helper below. Add a regression test so it stays true.

## What is broken

COMMON runs when the families differ, and when same-family passthrough returns a retryable 429/5xx (`passthrough N — COMMON fallback`). One such fallback is enough to latch the session for good.

| Step | Where | What happens |
|---|---|---|
| Parse | `claudeAgent.parseRequest` (`src/proxy/adapters/claude.ts`) | Rebuilds `CommonRequest`. `safeguards` is dropped. Headers are not visible here. |
| Build | `claudeBackend.buildRequest` | New body. No `safeguards`. `anthropic-beta` is hardcoded to `claude-code-20250219,oauth-2025-04-20`. |
| Upstream parse | `claudeBackend.parseStreamChunk` / `createEventParser` | `message_delta` is read only for usage. `safeguard_results` is ignored. |
| Server loop | `src/gateway/server.ts` and `src/proxy/server.ts` | Only `usage`, `tool_call_delta`, `done`, and `error` are special-cased. Anything else is formatted immediately. |
| Agent format | `claudeAgent.formatStreamChunk` | Unknown events return `''`. The `done` frame's `message_delta` has no `safeguard_results`. |
| Non-stream | both servers → `formatResponse` | Assembled message has no `safeguard_results`. |

`claudeBackend.buildRequest` always sets `stream: true`, so a non-stream client still receives results via this SSE parse. Both the stream loop and the accumulate-then-`formatResponse` loop have to keep the field.

## Non-goals

- Do not invent `safeguard_results` for Grok, Codex, Gemini, Z.AI, Cursor, or Devin. The classifier runs only on the Anthropic API. A Claude Code session routed at a non-Claude model stays ineligible; that is the correct outcome. `/status` → **Auto mode server** stays `Disabled`.
- Do not rewrite tool-use ids. COMMON already forwards `content_block.id` as `tool_call_delta.id` and the Claude formatter emits that id. Leave id generation alone.
- Do not remove the Claude Code identity / billing system blocks or the OAuth beta. Those stay.
- Do not add a `payload.filter` entry for `safeguards`. An operator filter can still strip it; that is on the operator.

## Implementation

### 1. Carry the request fields on COMMON

`src/proxy/types.ts`, on `CommonRequest`:

```ts
/** Anthropic auto-mode body field. Opaque; only the Claude backend echoes it. */
anthropicSafeguards?: unknown;
/** Agent `anthropic-beta` values, split and trimmed. Claude backend merges them. */
anthropicBeta?: string[];
```

`claudeAgent.parseRequest`: if `Array.isArray(body.safeguards)`, set `anthropicSafeguards: body.safeguards`. Do not inspect the entries.

`anthropic-beta` is a header, and `parseRequest(path, body)` does not take headers. Do not change the `AgentAdapter` signature. After both existing `agent.parseRequest` call sites, when `sourceFamily === 'messages'`:

- `src/gateway/server.ts` (the `dropNamelessToolCalls(agent.parseRequest(...))` call)
- `src/proxy/server.ts` (the plain `agent.parseRequest` call)

split `anthropic-beta` on commas, trim, drop empties, and set `common.anthropicBeta`. Other backends ignore the field.

### 2. Send them on the Claude backend

`claudeBackend.buildRequest`:

- If `req.anthropicSafeguards !== undefined`, set `body.safeguards` to that value. No same-family gate: only a Messages agent sets the field, and only this backend reads it.
- Replace the hardcoded beta with a shared helper (also used by `rewriteClaude`):

```ts
export function claudeBetaHeader(agentBeta: string | string[] | undefined): string
```

Always include `claude-code-20250219` and `oauth-2025-04-20`, then the agent values, deduped, order stable (oauth pair first, then agent order). Accept either an array or the raw header string.

`rewriteClaude` should call this helper instead of inlining the `Set`. Behavior of the passthrough header must stay the same.

### 3. Carry the result back through COMMON

`CommonEvent` gains:

```ts
| { type: 'safeguard_results'; results: unknown }
```

`StreamCtx` and `CommonResponse` gain `safeguardResults?: unknown`.

`claudeBackend.parseStreamChunk`: when `j.type === 'message_delta'` and `j.delta` has `safeguard_results` (`in`, not truthiness — an empty array must pass), push `{ type: 'safeguard_results', results: j.delta.safeguard_results }`. Keep the existing usage extraction. `createEventParser` already forwards leftover lines to `parseStreamChunk`; do not swallow `message_delta` there.

Both event loops (`src/gateway/server.ts` stream and non-stream, `src/proxy/server.ts` stream and non-stream), next to the `usage` early-return:

```ts
if (ev.type === 'safeguard_results') { ctx.safeguardResults = ev.results; return; }
```

Do this before the `done` branch so the formatter sees it. `message_delta` arrives before `message_stop`.

`claudeAgent.formatStreamChunk`, on the `done` frame only, add it to the **same** `message_delta` delta that already carries `stop_reason`:

```ts
delta: {
  stop_reason: stopReason,
  stop_sequence: null,
  ...(ctx.safeguardResults !== undefined ? { safeguard_results: ctx.safeguardResults } : {}),
}
```

Do not emit a second `message_delta`. Do not put it on `message_start`.

`formatResponse`: when `resp.safeguardResults !== undefined`, set top-level `safeguard_results` on the message object.

Non-stream assembly in both servers already builds the `formatResponse` argument. Pass `safeguardResults: ctx.safeguardResults` through. Initialize `ctx` before the accumulate loop (it already exists).

Grok, Codex, agy, and Devin formatters never see the event because the server returns early. Their `return ''` / `return null` fallthrough stays. No change there.

### 4. Keep classifier 400s recognizable

Passthrough already writes the raw body with the upstream status. Leave it.

COMMON on the gateway goes through `sendUpstreamError` → `upstreamErrorResponse`, which preserves 400 but wraps the body and the caller prefixes `[asx-gateway] backend …`. Claude Code decides the beta was rejected from status 400 plus the message text (`dangerous-tool-use`, `safeguards`, `Input tag '…'`).

For `family === 'messages'`, when `errText` parses as an Anthropic error (`{ type: 'error', error: { ... } }`), return that JSON and the upstream status as-is. Do not prefix and do not rewrap. Keep the current wrap for non-JSON and for other families.

The proxy's COMMON path turns a pre-stream failure into a 200 SSE message (`src/proxy/server.ts`). That hides the 400 from Claude Code. The process on 8080 is the gateway, so this is secondary, but the same raw-Anthropic-error pass-through should apply there when headers have not been sent: write the upstream status and the raw JSON, do not convert it into a fake assistant message.

## Tests

`src/proxy/passthrough.test.ts` (existing claude→claude case):

- Request body `safeguards: [{ type: 'dangerous_tool_use', classifier_context: 'opaque' }]` is on the upstream body unchanged.
- Request header `anthropic-beta: auto-mode-classifier-2026-07-16,dangerous-tool-use-2026-09-03` is merged, and `oauth-2025-04-20` is still present.
- Upstream SSE containing `message_delta` with `delta.safeguard_results` is in the client body verbatim (the test already asserts byte equality; extend the fixture).

`src/proxy/adapters/claude.test.ts`:

- `buildRequest` copies `anthropicSafeguards` and merges `anthropicBeta` with the OAuth pair.
- `parseStreamChunk` emits `safeguard_results` from a `message_delta` whose results are `[]` (presence, not truthiness) and still emits usage.
- `formatStreamChunk` of `done`, after `ctx.safeguardResults` is set, emits one `message_delta` whose `delta.safeguard_results` is that value, then `message_stop`.
- `formatResponse` sets top-level `safeguard_results`.
- A 400 Anthropic error body is returned unmodified by `upstreamErrorResponse` (or the helper you extract for it).

Run `npx vitest run src/proxy/passthrough.test.ts src/proxy/adapters/claude.test.ts` and whatever test covers `upstreamErrorResponse`.

## Docs

Add a short subsection to `docs/providers/claude.md` under inference: auto mode server checks require `safeguards` and the agent `anthropic-beta` list to reach `api.anthropic.com`, and `safeguard_results` to come back on `message_delta.delta` with tool-use ids unchanged. Passthrough already does this; COMMON must too. Non-Claude backends cannot. Point at this plan and the two Anthropic docs.

## Done when

- Claude→Claude passthrough and Claude→Claude COMMON fallback both deliver a fixture `safeguard_results` back to a Messages client, keyed by the original tool-use ids.
- A Messages 400 whose body is Anthropic's error JSON is not wrapped.
- No `safeguard_results` is synthesized for any other backend.
- A live check (not a unit test): Claude Code pointed at `http://127.0.0.1:8080` with a **Claude** model, auto mode on, `/status` shows **Auto mode server: Enabled**. On a Grok/Codex/Gemini model it stays `Disabled`.
