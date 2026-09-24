// Worker-side warning filter (mirrors vitest's own suppress-warnings.cjs):
// node:sqlite still emits ExperimentalWarning on older Node 24.x. Hide only
// that known-benign line; everything else prints as usual.
const SQLITE_WARNING = 'SQLite is an experimental feature';

const origEmit = process.emit.bind(process);
(process as any).emit = function (event: string, ...args: any[]) {
  if (event === 'warning') {
    const w = args[0] as any;
    const msg = typeof w === 'object' ? w?.message : String(w ?? '');
    if (typeof msg === 'string' && msg.includes(SQLITE_WARNING)) return false;
  }
  return (origEmit as any)(event, ...args);
};

export {};

// Keep the host's gateway.json (inbound keys, routing) out of unit tests.
process.env.ASX_GATEWAY_CONFIG ??= `${process.env.TMPDIR || '/tmp'}/asx-test-no-gateway.json`;
process.env.ASX_HARNESS_HOMES ??= `${process.env.TMPDIR || '/tmp'}/asx-test-harness-homes`;
