// gateway.json `payload` rules (CLIProxyAPI payload.default / override / filter):
// per model glob + upstream wire, applied to the upstream JSON body right before it
// is sent — on the passthrough rewrite and on the COMMON-built request alike.
//
//   default   set a path only when the client's request did not carry it
//   override  always set the path
//   filter    delete the path
//
// Paths are dotted (`a.b.0.c`). Binary upstream bodies (Cursor Connect-RPC) are
// left alone.
import type { GatewayConfig } from '../gateway/gateway-config.js';
import { globMatch } from '../gateway/glob.js';

export interface PayloadTarget {
  model: string;
  upstreamWire?: string;
  clientWire?: string;
}

type RuleModel = { name: string; protocol?: string; fromProtocol?: string };

function ruleApplies(models: RuleModel[], t: PayloadTarget): boolean {
  return models.some((m) => globMatch(m.name, t.model)
    && (!m.protocol || m.protocol === t.upstreamWire)
    && (!m.fromProtocol || m.fromProtocol === t.clientWire));
}

function splitPath(p: string): string[] {
  return p.split('.').filter(Boolean);
}

export function getPath(obj: any, p: string): unknown {
  let cur = obj;
  for (const k of splitPath(p)) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

export function hasPath(obj: any, p: string): boolean {
  let cur = obj;
  for (const k of splitPath(p)) {
    if (cur == null || typeof cur !== 'object' || !(k in cur)) return false;
    cur = cur[k];
  }
  return true;
}

export function setPath(obj: any, p: string, value: unknown): void {
  const keys = splitPath(p);
  let cur = obj;
  keys.forEach((k, i) => {
    if (i === keys.length - 1) { cur[k] = value; return; }
    if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = /^\d+$/.test(keys[i + 1]) ? [] : {};
    cur = cur[k];
  });
}

export function deletePath(obj: any, p: string): void {
  const keys = splitPath(p);
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur == null || typeof cur !== 'object') return;
    cur = cur[keys[i]];
  }
  if (cur && typeof cur === 'object') {
    const last = keys[keys.length - 1];
    if (Array.isArray(cur) && /^\d+$/.test(last)) cur.splice(Number(last), 1);
    else delete cur[last];
  }
}

export function hasPayloadRules(cfg: GatewayConfig): boolean {
  const p = cfg.payload;
  return !!(p && (p.default.length || p.override.length || p.filter.length));
}

/**
 * Apply rules to a parsed body in place. `original` is the client's request body
 * (for `default`: a path the client sent is never defaulted over).
 */
export function applyPayloadRulesToObject(body: any, cfg: GatewayConfig, t: PayloadTarget, original?: any): boolean {
  if (!body || typeof body !== 'object') return false;
  let changed = false;
  const defaulted = new Set<string>();
  for (const rule of cfg.payload.default) {
    if (!ruleApplies(rule.models as RuleModel[], t)) continue;
    for (const [p, v] of Object.entries(rule.params)) {
      if (defaulted.has(p) || hasPath(body, p) || (original && hasPath(original, p))) continue;
      setPath(body, p, v);
      defaulted.add(p);
      changed = true;
    }
  }
  for (const rule of cfg.payload.override) {
    if (!ruleApplies(rule.models as RuleModel[], t)) continue;
    for (const [p, v] of Object.entries(rule.params)) { setPath(body, p, v); changed = true; }
  }
  for (const rule of cfg.payload.filter) {
    if (!ruleApplies(rule.models as RuleModel[], t)) continue;
    for (const p of rule.params) {
      if (hasPath(body, p)) { deletePath(body, p); changed = true; }
    }
  }
  return changed;
}

/** String/bytes body variant for upstream requests. Non-JSON bodies pass through. */
export function applyPayloadRules<B extends string | Uint8Array>(body: B, cfg: GatewayConfig, t: PayloadTarget, original?: any): B {
  if (typeof body !== 'string' || !hasPayloadRules(cfg)) return body;
  let obj: any;
  try { obj = JSON.parse(body); } catch { return body; }
  // Code Assist wraps the Gemini request as {model, project, request:{…}}.
  const target = obj && typeof obj.request === 'object' && obj.project !== undefined ? obj.request : obj;
  return (applyPayloadRulesToObject(target, cfg, t, original) ? JSON.stringify(obj) : body) as B;
}
