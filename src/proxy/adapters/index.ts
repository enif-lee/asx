// Adapter registry. Add a provider = add one module here. No converter changes elsewhere.
import type { AgentAdapter, BackendAdapter } from '../types.js';
import { grokAgent, grokBackend } from './grok.js';
import { codexBackend, codexAgent } from './codex.js';
import { claudeAgent, claudeBackend } from './claude.js';
import { zaiBackend } from './zai.js';
import { agyAgent, agyBackend } from './agy.js';
import { cursorBackend } from './cursor.js';
import { devinBackend } from './devin.js';
import { devinAgent } from './devin-agent.js';

const AGENTS: Record<string, AgentAdapter> = {
  grok: grokAgent,
  // Pi coding agent (https://pi.dev) speaks OpenAI Chat Completions via models.json
  // custom providers (`api: "openai-completions"`). Reuse the grok agent wire adapter.
  pi: grokAgent,
  codex: codexAgent,
  claude: claudeAgent,
  agy: agyAgent,
  gemini: agyAgent,
  devin: devinAgent,
};

const BACKENDS: Record<string, BackendAdapter> = {
  codex: codexBackend,
  grok: grokBackend,
  claude: claudeBackend,
  zai: zaiBackend,
  agy: agyBackend,
  gemini: agyBackend,
  cursor: cursorBackend,
  devin: devinBackend,
};

const norm = (p: string) => {
  const k = p.toLowerCase();
  if (k.includes('claude')) return 'claude';
  if (k === 'gemini') return 'agy';
  return k;
};

export function pickAgent(provider: string): AgentAdapter | undefined { return AGENTS[norm(provider)]; }
export function pickBackend(provider: string): BackendAdapter | undefined { return BACKENDS[norm(provider)]; }
