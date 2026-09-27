// Claude Code's built-in Opus/Sonnet/Haiku/Fable model slots, shared by the
// launch-time inject (which fills them) and the gateway (which re-picks a slot
// on the session's own account for subagent requests).

// There are exactly these four, in this order.
export const CLAUDE_MODEL_SLOTS = ['OPUS', 'SONNET', 'HAIKU', 'FABLE'];

const FAST_RE = /haiku|flash|fast|mini|luna|lite|lightning|nano|small/i;
const STRONG_RE = /opus|\bsol\b|\bpro\b|max|ultra|terra|grok 4\.7(?! fast)|glm5\.3(?! flash)/i;

/**
 * Slots for `$profile $name` ids (launch order puts the chosen backend's own
 * models first): Claude Code sends background work (titles, hooks, Explore
 * subagents) to HAIKU and heavy subagents to OPUS, so fill them by role from
 * the backend account instead of by list position.
 * Order: OPUS, SONNET, HAIKU, FABLE.
 */
export function pickRoleSlots(ids: string[]): string[] {
  const acct = ids[0].split(' ')[0];
  const own = ids.filter((id) => id.split(' ')[0] === acct);
  const pool = own.length ? own : ids;
  const nonFable = pool.filter((id) => !/fable/i.test(id));
  const base = nonFable.length ? nonFable : pool;
  const sonnet = base.find((id) => /sonnet/i.test(id)) || base.find((id) => !FAST_RE.test(id)) || base[0];
  const opus = base.find((id) => /opus/i.test(id)) || base.find((id) => STRONG_RE.test(id) && !FAST_RE.test(id)) || sonnet;
  const haiku = base.find((id) => /haiku/i.test(id)) || base.find((id) => FAST_RE.test(id)) || sonnet;
  const fable = pool.find((id) => /fable/i.test(id)) || opus;
  return [opus, sonnet, haiku, fable];
}

// Slot env values carry the slot name plus the launch-time pick, so the
// gateway can tell a slot alias (subagent `model: haiku`) from an explicit id.
const MARKER_RE = /^asx-slot:(opus|sonnet|haiku|fable):(.+)$/i;

export function slotMarker(slot: string, fallbackId: string): string {
  return `asx-slot:${slot.toLowerCase()}:${fallbackId}`;
}

export function parseSlotMarker(model: string): { slot: string; fallback: string } | undefined {
  const m = MARKER_RE.exec(model || '');
  return m ? { slot: m[1].toUpperCase(), fallback: m[2] } : undefined;
}
