// CLIProxyAPI-style thinking suffix on a model name: `model(high)`, `model(8192)`,
// `model(none)`, `model(auto)`. The suffix wins over whatever the body says and is
// written into the *client* body in the client's own wire shape, so both the
// passthrough rewrite and the COMMON agent parser pick it up unchanged.
import type { WireFamily } from '../proxy/wire-family.js';

export type ThinkingOverride =
  | { mode: 'none' }
  | { mode: 'auto' }
  | { mode: 'level'; level: string }
  | { mode: 'budget'; budget: number };

const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

// CLIProxyAPI internal/thinking/convert.go level ↔ budget table.
export const LEVEL_BUDGETS: Record<string, number> = {
  minimal: 512, low: 1024, medium: 8192, high: 24576, xhigh: 32768, max: 128000,
};

export function budgetToLevel(budget: number): string {
  let best = 'minimal';
  for (const l of LEVELS) if (budget >= LEVEL_BUDGETS[l]) best = l;
  return best;
}

function parseValue(raw: string): ThinkingOverride | null {
  const v = raw.trim().toLowerCase();
  if (v === 'none') return { mode: 'none' };
  if (v === 'auto' || v === '-1') return { mode: 'auto' };
  if ((LEVELS as readonly string[]).includes(v)) return { mode: 'level', level: v };
  if (/^\d+$/.test(v)) {
    const n = Number(v);
    return n === 0 ? { mode: 'none' } : { mode: 'budget', budget: n };
  }
  return null;
}

/**
 * Split a trailing `(value)` thinking suffix. Only values in the CLIProxyAPI grammar
 * count — `Gemini 3.1 Pro (preview)` keeps its parentheses as part of the name.
 */
export function splitThinkingSuffix(id: string): { model: string; thinking?: ThinkingOverride } {
  const s = id || '';
  if (!s.endsWith(')')) return { model: s };
  const open = s.lastIndexOf('(');
  if (open <= 0) return { model: s };
  const thinking = parseValue(s.slice(open + 1, -1));
  if (!thinking) return { model: s };
  return { model: s.slice(0, open).trimEnd(), thinking };
}

function levelOf(t: ThinkingOverride): string | undefined {
  if (t.mode === 'level') return t.level;
  if (t.mode === 'budget') return budgetToLevel(t.budget);
  return undefined;
}

// Claude models that take adaptive thinking + output_config.effort (claude-*-5+ and
// the 4.6+ line); older ones only know thinking.enabled + budget_tokens.
function claudeIsAdaptive(model: string): boolean {
  const m = model.toLowerCase().match(/claude-(?:[a-z]+-)?(\d+)(?:[.-](\d+))?/);
  if (!m) return true;
  const major = Number(m[1]);
  const minor = Number(m[2] || 0);
  return major >= 5 || (major === 4 && minor >= 6);
}

/**
 * Write the override into a request body of the given client wire. Returns a new
 * object; the input is not mutated.
 */
export function applyThinkingOverride(body: any, family: WireFamily | undefined, t: ThinkingOverride, model: string): any {
  const next = { ...(body || {}) };
  const level = levelOf(t);
  switch (family) {
    case 'responses': {
      const reasoning = { ...(next.reasoning || {}) };
      if (t.mode === 'none') reasoning.effort = 'none';
      else if (t.mode === 'auto') delete reasoning.effort;
      else reasoning.effort = level;
      next.reasoning = reasoning;
      return next;
    }
    case 'chat-completions': {
      if (t.mode === 'none') next.reasoning_effort = 'none';
      else if (t.mode === 'auto') delete next.reasoning_effort;
      else next.reasoning_effort = level;
      return next;
    }
    case 'messages': {
      if (t.mode === 'none') {
        next.thinking = { type: 'disabled' };
        if (next.output_config) { next.output_config = { ...next.output_config }; delete next.output_config.effort; }
        return next;
      }
      if (claudeIsAdaptive(model)) {
        next.thinking = { type: 'adaptive' };
        if (t.mode !== 'auto') next.output_config = { ...(next.output_config || {}), effort: level };
        return next;
      }
      const budget = t.mode === 'budget' ? t.budget : t.mode === 'level' ? LEVEL_BUDGETS[t.level] : LEVEL_BUDGETS.medium;
      next.thinking = { type: 'enabled', budget_tokens: budget };
      if (typeof next.max_tokens === 'number' && next.max_tokens <= budget) next.max_tokens = budget + 4096;
      return next;
    }
    case 'generateContent': {
      const gc = { ...(next.generationConfig || {}) };
      const tc: any = { ...(gc.thinkingConfig || {}) };
      delete tc.thinkingBudget;
      delete tc.thinkingLevel;
      const gemini3 = /gemini-(?:[3-9]|\d{2,})/i.test(model);
      if (t.mode === 'none') { tc.thinkingBudget = 0; tc.includeThoughts = false; }
      else if (t.mode === 'auto') { tc.thinkingBudget = -1; tc.includeThoughts = true; }
      else if (t.mode === 'budget' && !gemini3) { tc.thinkingBudget = t.budget; tc.includeThoughts = true; }
      else if (gemini3) { tc.thinkingLevel = level === 'minimal' ? 'low' : level === 'xhigh' || level === 'max' ? 'high' : level; tc.includeThoughts = true; }
      else { tc.thinkingBudget = LEVEL_BUDGETS[level || 'medium']; tc.includeThoughts = true; }
      gc.thinkingConfig = tc;
      next.generationConfig = gc;
      return next;
    }
    default:
      return next;
  }
}
