// The menubar app's window.webkit.messageHandlers.asxClient: read and change
// which gateway this Mac uses (client.json, same file as `asx remote set`).
// Absent in a plain browser, where `asx remote set` is the way to change it.

export interface ClientTarget {
  url: string;
  remote: boolean;
  local: string;
  hasKey: boolean;
  hasHarnessKey: boolean;
  /** ASX_GATEWAY_URL is set for the app: it wins over client.json. */
  envOverride: boolean;
}

export interface GatewayTestResult {
  ok: boolean;
  auth?: 'none' | 'accepted';
  error?: string;
}

type Bridge = { postMessage(msg: Record<string, unknown>): Promise<any> };

function bridge(): Bridge | null {
  return (window as any).webkit?.messageHandlers?.asxClient ?? null;
}

export function hasClientBridge(): boolean {
  return bridge() !== null;
}

export function getClientTarget(): Promise<ClientTarget> {
  return bridge()!.postMessage({ action: 'get' });
}

export function testGateway(url: string, key?: string): Promise<GatewayTestResult> {
  return bridge()!.postMessage({ action: 'test', url, ...(key ? { key } : {}) });
}

/** Omitted keys keep the saved ones; the app reloads onto the new gateway. */
export function saveClientTarget(t: { url: string; key?: string; harnessKey?: string }): Promise<{ ok: boolean }> {
  return bridge()!.postMessage({ action: 'set', ...t });
}

export function useLocalGateway(): Promise<{ ok: boolean }> {
  return bridge()!.postMessage({ action: 'clear' });
}
