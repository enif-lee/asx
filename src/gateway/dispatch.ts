import { pickBackend } from '../proxy/adapters/index.js';
import { fetchUpstreamWithRetry, forEachUpstreamEvent, toolAccumulator } from '../proxy/server.js';
import type { CommonEvent, CommonRequest, CommonUsage } from '../proxy/types.js';
import { mergeUsage, newUsageAcc } from '../proxy/usage-events.js';
import { dlog } from '../utils/log.js';
import { defaultStatsManager } from './stats.js';

export async function runCommonInference(opts: {
  common: CommonRequest;
  cred: { token: string; provider: string };
  targetAccount: string;
  reqId: string;
  sourceLabel?: string;
  isCancelled: () => boolean;
  onEvent: (ev: CommonEvent) => void | Promise<void>;
  onError?: (httpStatus?: number) => void;
}): Promise<void> {
  const targetProvider = opts.cred.provider.toLowerCase();
  const backend = pickBackend(targetProvider);
  if (!backend) throw new Error(`No backend adapter for ${targetProvider}`);
  const up = backend.buildRequest(opts.common, opts.cred.token);
  const src = opts.sourceLabel || 'agent';
  dlog(`[gateway:${opts.reqId}] dispatching ${opts.targetAccount} (${src} -> ${targetProvider}, model: ${opts.common.model})`);

  const { res: upstreamRes, errText } = await fetchUpstreamWithRetry(up, backend);
  const startedAt = Date.now();
  let usage = newUsageAcc();
  let failed = false;
  const finishRequest = (status: 'ok' | 'upstream_error' | 'client_cancelled' | 'error', error?: string) => {
    if (status === 'upstream_error' || status === 'error') opts.onError?.(upstreamRes.status);
    defaultStatsManager.recordRequest({
      account: opts.targetAccount, provider: targetProvider, model: opts.common.model,
      source: opts.sourceLabel || 'agent', stream: opts.common.stream, status,
      httpStatus: upstreamRes.status, durationMs: Date.now() - startedAt,
      input: usage.input, output: usage.output, cached: usage.cached, reasoning: usage.reasoning,
      error,
    });
  };

  if (!upstreamRes.ok || errText != null) {
    const detail = (errText ?? '').slice(0, 300);
    finishRequest('upstream_error', detail);
    opts.onEvent({ type: 'error', message: `[asx-gateway] backend ${targetProvider} error ${upstreamRes.status}: ${detail}` });
    opts.onEvent({ type: 'done' });
    return;
  }

  const tools = toolAccumulator(opts.common.tools);
  let sawDone = false;
  let terminated = false;
  let lastError = '';
  try {
    await forEachUpstreamEvent(upstreamRes.body, backend, async (ev) => {
      if (ev.type === 'usage') { usage = mergeUsage(usage, ev.usage); return; }
      if (ev.type === 'tool_call_delta') {
        tools.push(ev);
        return;
      }
      if (ev.type === 'done' || ev.type === 'error') {
        // Forward a terminal frame once — an upstream error followed by done must
        // not produce two finish frames on the agent wire.
        if (terminated) return;
        terminated = true;
        for (const t of tools.list()) await opts.onEvent(t);
        tools.clear();
        sawDone = true;
      }
      if (ev.type === 'error') { failed = true; lastError = ev.message || ''; }
      await opts.onEvent(ev);
    }, { isCancelled: opts.isCancelled });
    for (const t of tools.list()) await opts.onEvent(t);
    if (!sawDone && !opts.isCancelled()) {
      await opts.onEvent({ type: 'text', text: '\n[asx-gateway] upstream stream ended unexpectedly' });
      await opts.onEvent({ type: 'done' });
    }
  } finally {
    try { await upstreamRes.body?.cancel(); } catch {}
    finishRequest(opts.isCancelled() ? 'client_cancelled' : failed || !sawDone ? 'error' : 'ok', lastError || undefined);
  }
}
