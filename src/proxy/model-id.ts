/** Reasoning-effort tokens that used to be exploded into picker rows. Longest first. */
export const KNOWN_EFFORTS = ['extra-high', 'xhigh', 'ultra', 'minimal', 'medium', 'high', 'low', 'none', 'max'] as const;

const ROUTING_TOKENS = ['priority', 'fast'] as const;

/** Split a trailing `model-effort` id. `glm-4.5-air` is not an effort variant. */
export function splitEffortSuffix(id: string): { model: string; effort?: string } {
  const lower = id.toLowerCase();
  for (const e of KNOWN_EFFORTS) {
    if (lower.endsWith(`-${e}`)) {
      return { model: id.slice(0, -(e.length + 1)), effort: e };
    }
  }
  return { model: id };
}

/**
 * Strip Devin effort variants without changing hyphen vs dot versions.
 *
 * Handles `{base}-{effort}`, `{base}-{effort}-{priority|fast}`, and
 * `{base}-{effort}-{1m}`. Does not strip a lone `-fast` / `-priority`
 * (SWE-1.6 Fast is a distinct model).
 */
export function stripEffortRouting(id: string): string {
  let s = id || '';
  let prev = '';
  while (s !== prev) {
    prev = s;
    const lower = s.toLowerCase();
    let cut = 0;
    for (const e of KNOWN_EFFORTS) {
      for (const r of ROUTING_TOKENS) {
        const suf = `-${e}-${r}`;
        if (lower.endsWith(suf)) {
          cut = suf.length;
          break;
        }
      }
      if (cut) break;
    }
    if (cut) {
      s = s.slice(0, -cut);
      continue;
    }
    const ctx = lower.match(/-(\d+[mk])$/);
    if (ctx) {
      const before = lower.slice(0, -ctx[0].length);
      const effort = KNOWN_EFFORTS.find((e) => before.endsWith(`-${e}`));
      if (effort) {
        s = s.slice(0, -(effort.length + 1 + ctx[0].length)) + s.slice(-ctx[0].length);
        continue;
      }
    }
    const effort = KNOWN_EFFORTS.find((e) => lower.endsWith(`-${e}`));
    if (effort) s = s.slice(0, -(effort.length + 1));
  }
  return s;
}

/**
 * Grouping/routing key: strip Devin effort + priority/fast suffixes,
 * keep context windows (`[1m]` / `-1m`), and treat `glm-5-3` as `glm-5.3`.
 */
/**
 * Devin GetChatMessage f21 wants an effort variant (`grok-4-6-high`), not a
 * picker base (`grok-4-6`). Catalog rows often add `-priority` / `-fast`
 * after the effort — those routing tokens are not valid on the wire.
 */
export function devinWireModelId(id: string): string {
  const s = id || '';
  const lower = s.toLowerCase();
  for (const e of KNOWN_EFFORTS) {
    for (const r of ROUTING_TOKENS) {
      const suf = `-${e}-${r}`;
      if (lower.endsWith(suf)) return s.slice(0, -(r.length + 1));
    }
  }
  return s;
}

/**
 * Effort variants GetChatMessage accepted in live probes (2026-09-15, p.devin).
 * Presence means the wire wants `base-effort`; the bare id is permission_denied.
 * First entry is the family default; unsupported requests snap to the nearest
 * listed value (`swe-2-low` → `swe-2-medium`). Bases absent here are sent
 * verbatim — either the bare id works (swe-1-6, kimi-k2-*, *-review) or the
 * variant string is opaque.
 */
const DEVIN_FAMILY_EFFORTS: Record<string, readonly string[]> = {
  'swe-2': ['high', 'medium', 'max'],
  'swe-1-7': ['medium'],
  'swe-1-7-lightning': ['medium'],
  'claude-opus-5': ['medium', 'high', 'low', 'xhigh', 'max'],
  'claude-sonnet-5': ['medium', 'high', 'low', 'xhigh', 'max'],
  'claude-opus-4-8': ['medium', 'high', 'low', 'xhigh', 'max'],
  'claude-opus-4-7': ['medium', 'high', 'low', 'xhigh', 'max'],
  'claude-fable-5-1': ['medium', 'high', 'low', 'xhigh', 'max'],
  'claude-5-fable': ['medium', 'high', 'low', 'xhigh', 'max'],
  'gpt-5-6-sol': ['medium', 'high', 'low', 'xhigh', 'max'],
  'gpt-5-6-terra': ['medium', 'high', 'low', 'xhigh', 'max'],
  'gpt-5-6-luna': ['medium', 'high', 'low', 'xhigh', 'max'],
  'gpt-6-astra': ['medium', 'high', 'low', 'xhigh', 'max'],
  'gpt-5-5': ['medium', 'high', 'low', 'xhigh'],
  'gpt-5-4-mini': ['medium', 'high', 'low', 'xhigh'],
  'grok-4-6': ['high', 'medium', 'low', 'xhigh'],
  'grok-4-5': ['high', 'medium', 'low'],
  'deepseek-v4-pro': ['high', 'low', 'max'],
  'deepseek-v4-flash': ['high', 'low', 'max'],
  'deepseek-v4-1-flash': ['high', 'low', 'max'],
  'kimi-k3': ['high', 'low', 'max'],
  'glm-5-3': ['high', 'low', 'max'],
  'glm-5-3-flash': ['high', 'low', 'max'],
  'gemini-3-flash': ['low', 'medium', 'high'],
  'gemini-3-1-flash': ['low', 'medium', 'high'],
  'gemini-3-1-pro-flash': ['low', 'medium', 'high'],
  'inkling': ['high', 'low', 'xhigh', 'max'],
};

const DEVIN_EFFORT_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 };

/**
 * Private upstream enum aliases that cannot be inferred from catalog ids
 * (CPA devin_models.go specialDevinAliases). `claude-sonnet-4-5` splits by
 * effort: thinking requested → MODEL_PRIVATE_3, otherwise MODEL_PRIVATE_2.
 */
const DEVIN_PRIVATE_ALIASES: Record<string, string> = {
  'claude-haiku-4-5': 'MODEL_PRIVATE_11',
  'gpt-4-1': 'MODEL_CHAT_GPT_4_1_2025_04_14',
};

/** Effort variants a Devin picker base accepts, or undefined when it is sent verbatim. */
export function devinEffortVariants(base: string): readonly string[] | undefined {
  return DEVIN_FAMILY_EFFORTS[stripEffortRouting(devinWireModelId(base))];
}

/** Cursor `[effort=…]` / trailing `-low`. Leaves literal tags like `glm-5.2[1m]`. */
export function peelModelEffort(id: string): { base: string; effort?: string } {
  const s = id || '';
  const br = s.match(/^(.*)\[([^\]]+)\]$/);
  if (br) {
    const params: Record<string, string> = {};
    for (const part of br[2].split(',')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      params[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
    if (params.effort) return { base: br[1], effort: params.effort };
    if (/=/.test(br[2])) return { base: br[1] };
  }
  const split = splitEffortSuffix(s);
  return split.effort ? { base: split.model, effort: split.effort } : { base: s };
}

/** Map harness/COMMON effort onto the Devin chat variant names. */
export function normalizeDevinEffort(effort?: string): string | undefined {
  if (!effort) return undefined;
  const l = effort.toLowerCase();
  if (l === 'low' || l === 'minimal' || l === 'none') return 'low';
  if (l === 'medium') return 'medium';
  if (l === 'high') return 'high';
  if (l === 'xhigh' || l === 'extra-high') return 'xhigh';
  if (l === 'max' || l === 'ultra') return 'max';
  return undefined;
}

function snapDevinEffort(base: string, want?: string, current?: string): string | undefined {
  const allowed = DEVIN_FAMILY_EFFORTS[base];
  if (!allowed?.length) return want || current;
  if (want && allowed.includes(want)) return want;
  if (!want && current && allowed.includes(current)) return current;
  if (!want) return allowed[0];
  const target = DEVIN_EFFORT_RANK[want] ?? 1;
  return [...allowed].sort((a, b) => {
    const da = Math.abs((DEVIN_EFFORT_RANK[a] ?? 1) - target);
    const db = Math.abs((DEVIN_EFFORT_RANK[b] ?? 1) - target);
    return da - db || allowed.indexOf(a) - allowed.indexOf(b);
  })[0];
}

/** Collapse a picker/catalog id to the variant Devin's chat RPC accepts. */
export function restoreDevinWireModel(id: string, effort?: string): string {
  const peeled = peelModelEffort(id);
  const wired = devinWireModelId(peeled.base);
  const base = stripEffortRouting(wired);
  const current = wired !== base ? splitEffortSuffix(wired).effort : undefined;
  const want = normalizeDevinEffort(effort || peeled.effort);
  // Private enum aliases (MODEL_PRIVATE_*) — checked on the canonical base
  // before any variant logic; these ids are opaque to the wire.
  const canonicalBase = base.toLowerCase().replace(/\./g, '-');
  if (DEVIN_PRIVATE_ALIASES[canonicalBase]) return DEVIN_PRIVATE_ALIASES[canonicalBase];
  if (canonicalBase === 'claude-sonnet-4-5' || canonicalBase.includes('sonnet-4-5')) {
    // CPA: thinking/effort requested → PRIVATE_3, bare/none → PRIVATE_2.
    const rawEffort = (effort || peeled.effort || '').toLowerCase();
    return rawEffort && rawEffort !== 'none' ? 'MODEL_PRIVATE_3' : 'MODEL_PRIVATE_2';
  }
  const familyUsesVariants = wired !== base || !!DEVIN_FAMILY_EFFORTS[base];
  if (!familyUsesVariants) return wired;
  const snapped = snapDevinEffort(base, want, current);
  return snapped ? `${base}-${snapped}` : wired;
}

/** Devin CLI `--model` slug: lowercase and collapse whitespace to `-`. Dots stay. */
export function slugPresentedModelId(id: string): string {
  return String(id || '').trim().toLowerCase().replace(/\s+/g, '-');
}

export function canonicalizeModelId(id: string): string {
  let s = (id || '').trim().toLowerCase();
  s = s.replace(/\[([^\]]+)\]/g, '-$1');
  s = s.replace(/\s+/g, '-');
  s = stripEffortRouting(s);
  let prev = '';
  while (s !== prev) {
    prev = s;
    // Version dots only. Do not turn the `1` in `-1m` into `.1m`.
    s = s.replace(/(\d{1,2})-(\d{1,2})(?![.\d]|[mk]\b)/g, '$1.$2');
  }
  return s;
}

/**
 * Token context windows for model ids whose provider catalogs do not report
 * one. Only values that differ from the 200k fallback belong here — matching
 * is normalize-then-exact, then longest prefix on a `-` boundary so e.g.
 * `gemini-3-pro-high` resolves via `gemini`. Conservative on purpose: an
 * understated window just compacts earlier; an overstated one overflows.
 */
export const KNOWN_MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  // OpenAI codex-line slugs observed in Codex's own models catalog.
  'gpt-5': 272_000,
  'gpt-5.5': 272_000,
  'gpt-5.6-sol': 272_000,
  'gpt-5.6-terra': 272_000,
  'gpt-5.6-luna': 272_000,
  'gpt-6-astra': 272_000,
  'gpt-reserve': 272_000,
  'codex-auto-review': 272_000,
  'grok-4': 256_000,
  'kimi-k2': 256_000,
  'kimi-k2-5-1m': 1_000_000,
  'gemini': 1_000_000,
  'deepseek': 128_000,
  'glm-4': 128_000,
  // Z.AI's long-context variants (dash and dotted spellings both appear).
  'glm-5-2-1m': 1_000_000,
  'glm-5.2-1m': 1_000_000,
};

/**
 * Best-known token window for an upstream model id (NOT a presented/virtual
 * label like "p.devin SWE 2" — resolve through the alias first). Normalizes:
 * lowercase, `[x]` → `-x` (keeps the 1m marker), `_`/spaces → `-`, then strips
 * effort suffixes. Exact match first, then longest prefix on a `-`/`.` boundary
 * so `gemini-3-pro-high` resolves via `gemini` and `glm-4.5` via `glm-4`.
 * Returns undefined when nothing is known — callers apply their own fallback.
 */
export function contextWindowForModelId(id: string | undefined | null): number | undefined {
  if (!id) return undefined;
  const norm = stripEffortRouting(
    String(id).trim().toLowerCase()
      .replace(/\[([^\]]+)\]/g, '-$1')
      .replace(/[\s_]+/g, '-'),
  );
  if (!norm) return undefined;
  const exact = KNOWN_MODEL_CONTEXT_WINDOWS[norm];
  if (exact) return exact;
  let best: number | undefined;
  let bestLen = 0;
  for (const key of Object.keys(KNOWN_MODEL_CONTEXT_WINDOWS)) {
    if (key.length > bestLen && norm.startsWith(key) && '-.'.includes(norm[key.length] ?? '')) {
      best = KNOWN_MODEL_CONTEXT_WINDOWS[key];
      bestLen = key.length;
    }
  }
  return best;
}
