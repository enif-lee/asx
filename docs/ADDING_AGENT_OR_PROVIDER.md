# Adding an Agent or Provider

This guide lists the implementation points for adding a new provider, a new native agent, or both.

ASX has three separate concerns:

```mermaid
flowchart LR
  Profile["Profile home<br/>credential/profile"]
  Agent["Native agent<br/>CLI process"]
  Backend["Backend provider<br/>upstream API"]
  Proxy["ASX Proxy<br/>wire conversion"]

  Profile --> Agent
  Agent -- "same wire" --> Backend
  Agent -- "different wire" --> Proxy --> Backend
```

## First Decision

Decide which shape you are adding:

| Shape | Example | Required work |
|---|---|---|
| Credential provider only | API-key service with no CLI | provider adapter |
| Backend only | ZAI routed through Codex/Grok | backend adapter + models |
| Native agent only | New CLI using existing backend | harness id + inject + agent adapter |
| Full provider + agent | Claude, Codex, Grok style | provider adapter + agent adapter + backend adapter |

New providers also need vault login support (the default `asx login` path): a `vaultLoginCommand()` mapping, a container credential path, and a harness installer recipe — see Release Checklist.

Keep provider-specific behavior inside the provider or proxy adapter. Add branches in `src/cli.ts` only when the lifecycle really differs.

## Provider Adapter

Provider adapters live under `src/providers` and implement `ProviderAdapter` from `src/providers/base.ts`.

Checklist:

- Add or reuse a provider adapter module.
- Register it in `src/providers/index.ts`.
- Add provider aliases or target names to `normalizeProvider()` / `KNOWN_TARGET_PROVIDERS` only when users should type those names.
- Add focused tests for `loadCurrent`, `login`, `switchTo`, `getUsage`, `getQuotas`, and `refresh` only when implemented.

Adapter responsibilities:

| Method | When to implement |
|---|---|
| `loadCurrent(name)` | The provider has a native credential or env key ASX can snapshot. |
| `login(name)` | ASX must collect an API key or run a custom login flow. |
| `getLoginCommand()` | The provider already has a native CLI login command. |
| `switchTo(name)` | Normal CLI usage should be changed to this stored profile. |
| `getCurrentCredential()` | `asx list` should mark the live account in the System column. |
| `getUsage(name)` | A stable usage or quota endpoint exists. |
| `getQuotas(name)` | The dashboard should show labeled quota windows with real starts. |
| `isExpired()` / `refresh()` | Stored credentials expire and can be refreshed safely. |
| `clearCurrent()` | `asx login --host` needs to temporarily remove local native state before native login. |

## Profile Home Rules

Use `src/storage/secure-store.ts` for credentials:

```ts
await setSecret(provider, name, rawCredential);
const rawCredential = await getSecret(provider, name);
```

Rules:

- Each profile's home directory is the source of truth for its stored credential.
- `setSecret`/`getSecret` read/write a `0600` file inside the profile home (`<asx config>/profiles/<provider>-<name>/`), named to match the provider's native auth file so the same directory can be handed to the native CLI via its home env var.
- `asx load` creates system profiles that use the provider's normal user-level home at runtime; `asx login` creates vault profiles (native login inside the Docker container) unless `--host` is given, which creates isolated profiles unless the target profile is already current in system.
- Account metadata belongs in `src/storage/account-store.ts`, not with the credential.
- Prefer plain `0600` files under the asx config dir. Use provider-native secure storage only when the provider itself does so, such as Claude on macOS Keychain.
- Do not store secrets in README, config samples, tests, or logs.
- Preserve the provider's native credential shape when snapshotting. If the native file is a JSON wrapper, store the wrapper unless there is a clear reason to extract one field.

`switchTo()` may mutate provider-native state. Launched harnesses run on the host pointed at the gateway; only `asx login` (vault) and `asx switch` write credentials.

## Native Agent Configuration

If the provider has a native CLI with a home directory, add an agent spec in `src/cli.ts` (used for `--host` login isolation):

```ts
const AGENT_SPEC: Record<string, AgentSpec> = {
  provider: {
    bin: 'provider-cli',
    homeEnv: 'PROVIDER_HOME',
    file: 'auth.json',
    bypass: [],
    stub: null,
  },
};
```

Checklist:

- Use the native CLI's real config/home environment variable.
- Seed only the files required to make the agent start.
- Keep generated runtime files inside the profile home.
- Add bypass flags only if the native CLI already supports them.
- Add config injection in `src/proxy/inject.ts` when this agent can be routed through the gateway.
- Add an injection test in `src/proxy/inject.test.ts`.

Prefer profile homes (or temp dirs for launch-time injection) over editing the user's global native config. Use the provider's real home env var when the provider's own refresh/session flow expects a consistent config path.

## Proxy Adapter

ASX Proxy uses a hub-and-spoke shape:

```mermaid
flowchart LR
  AgentWire["agent wire"]
  Common["COMMON request/events"]
  BackendWire["backend wire"]

  AgentWire --> Common --> BackendWire
  BackendWire --> Common --> AgentWire
```

Do not add provider-to-provider converters. Each adapter only converts between its own wire format and `COMMON` from `src/proxy/types.ts`.

### Backend Provider

Add a backend adapter when a stored profile can call an upstream API.

Checklist:

- Add `src/proxy/adapters/<provider>.ts`.
- Implement `BackendAdapter.buildRequest()`.
- Implement `BackendAdapter.parseStreamChunk()`.
- Register it in `src/proxy/adapters/index.ts`.
- Add default choices in `src/proxy/models.ts`.
- Add adapter tests in `src/proxy/adapters/adapters.test.ts`.

`buildRequest()` receives the raw stored credential. Stored backend credentials never leave the gateway; launched agents only see the gateway endpoint.

### Native Agent Frontend

Add an agent adapter when a CLI sends requests to ASX Proxy.

Checklist:

- Implement `AgentAdapter.parseRequest()`.
- Implement streaming headers and chunk formatting.
- Implement non-stream response formatting.
- Register the agent adapter in `src/proxy/adapters/index.ts`.
- Add config injection in `src/proxy/inject.ts`.
- Add server or adapter tests for the wire format.

Keep unsupported features explicit. If tools, images, cache control, or provider-specific metadata are not translated, pass through only when safe or return a clear error.

## Models

Backend model choices live in `src/proxy/models.ts`.

Checklist:

- Add a default model list for the backend provider.
- Use `id` for what the agent sees.
- Use `model` for the upstream model id.
- Use `effort` only when the backend supports reasoning effort.
- Keep `ASX_<PROVIDER>_MODELS` override working.

The first model is the default used by injected agent config.

## Usage Tracking

Add `getUsage()` only when there is a stable provider endpoint.

Rules:

- Prefer quota endpoints over local logs.
- One line per window: `<label>: [bar] used X% - resets yyyy-MM-dd HH:mm (... left)`.
- Use `renderUsageBar(usedPct, elapsedFrac)` for quota bars (used-fill, level colors, elapsed shading).
- Show used percent only (no remaining percent, no `(used/limit)` duplicates, no `billingPeriodEnd=` lines).
- Do not label usage statistics as limits.
- On auth failure, return a clear re-login or failed-fetch message.

Add `getQuotas()` alongside `getUsage()` so the dashboard can render one bar per window:

- Return windows in the same order as the text lines, each with `label`, `used`, `limit: 100`, `resetsAt`, and the real `windowStart`.
- Derive `windowStart` from the API (cycle/period start) or from fixed window lengths — never from fetch time.
- Return `[]` when quota is unknowable; omit the method entirely when the provider has no window quota (gateway falls back to text parsing).

## Tests

Minimum tests by change type:

| Change | Test file |
|---|---|
| Provider credential flow | `src/providers/*.test.ts` |
| Profile-home storage behavior | `src/storage/secure-store.test.ts` |
| Proxy adapter | `src/proxy/adapters/adapters.test.ts` |
| Proxy routing/models | `src/proxy/server.test.ts` |
| Config injection | `src/proxy/inject.test.ts` |
| CLI flow | CLI-level test or focused provider/proxy tests |

Run:

```bash
npm test
npm run build
```

## Release Checklist

- Provider is registered.
- Native agent target is normalized if users can type it.
- Profile credentials are stored through `secure-store.ts`.
- Vault login works: `vaultLoginCommand()` mapping, container credential path, and a harness installer recipe (npm package or curl installer) so `asx login` succeeds in the vault image.
- Native config writes are isolated unless the command is `switch`.
- Proxy adapter is registered for each supported role: agent, backend, or both.
- Model choices appear through `/models` and `/v1/models`.
- Usage output follows the `<label>: [bar] used X% - resets ...` spec and matches `getQuotas()` windows.
- README supported-provider table is updated.
- `ARCHITECTURE.md` is updated when the provider adds a new credential or proxy pattern.
