import { pickBackend } from '../proxy/adapters/index.js';
import { fetchUpstreamWithRetry, forEachUpstreamEvent, toolAccumulator } from '../proxy/server.js';
import type { CommonEvent, CommonRequest } from '../proxy/types.js';
import { dlog } from '../utils/log.js';
import { defaultStatsManager } from './stats.js';

export async function runCommonInference(opts: {
  common: CommonRequest;
  cred: { token: string; provider: string };
  targetAccount: string;
  reqId: string;
  sourceLabel?: string;
  isCancelled: () => boolean;
  onEvent: (ev: CommonEvent) => void;
}): Promise<void> {
  const targetProvider = opts.cred.provider.toLowerCase();
  const backend = pickBackend(targetProvider);
  if (!backend) throw new Error(`No backend adapter for ${targetProvider}`);
  const up = backend.buildRequest(opts.common, opts.cred.token);
  const src = opts.sourceLabel || 'agent';
  dlog(`[gateway:${opts.reqId}] dispatching ${opts.targetAccount} (${src} -> ${targetProvider}, model: ${opts.common.model})`);

  const { res: upstreamRes, errText } = await fetchUpstreamWithRetry(up, backend);
  defaultStatsManager.recordUsage(opts.targetAccount, targetProvider);

  if (!upstreamRes.ok || errText != null) {
    const detail = (errText ?? '').slice(0, 300);
    opts.onEvent({ type: 'error', message: `[asx-gateway] backend ${targetProvider} error ${upstreamRes.status}: ${detail}` });
    opts.onEvent({ type: 'done' });
    return;
  }

  const tools = toolAccumulator();
  let sawDone = false;
  try {
    await forEachUpstreamEvent(upstreamRes.body, backend, (ev) => {
      if (ev.type === 'tool_call_delta') {
        tools.push(ev);
        return;
      }
      if (ev.type === 'done' || ev.type === 'error') {
        for (const t of tools.list()) opts.onEvent(t);
        tools.clear();
        sawDone = true;
      }
      opts.onEvent(ev);
    }, { isCancelled: opts.isCancelled });
    for (const t of tools.list()) opts.onEvent(t);
    if (!sawDone && !opts.isCancelled()) {
      opts.onEvent({ type: 'text', text: '\n[asx-gateway] upstream stream ended unexpectedly' });
      opts.onEvent({ type: 'done' });
    }
  } finally {
    try { await upstreamRes.body?.cancel(); } catch {}
  }
}
