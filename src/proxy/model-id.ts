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
