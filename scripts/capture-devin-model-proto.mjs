#!/usr/bin/env node
// Fetch real GetCliModelConfigs proto and print field numbers only (no secrets).
import { readVaultAccountCredential } from '../src/providers/vault-credential.ts';
import { concat, decodeFields, encodeField } from '../src/proxy/adapters/cursor-proto.ts';
import {
  DEVIN_DEFAULT_SERVER,
  DEVIN_MODELS_PATH,
  devinApiKeyFromCred,
  devinServerUrlFromCred,
} from '../src/providers/devin.ts';

function summarize(buf, depth = 0) {
  const rows = [];
  for (const f of decodeFields(buf)) {
    const wire = f.wire === 0 ? 'varint' : f.wire === 2 ? 'len' : `w${f.wire}`;
    let extra = '';
    if (f.wire === 2 && f.value instanceof Uint8Array) {
      const inner = (() => { try { return decodeFields(f.value); } catch { return []; } })();
      const text = new TextDecoder().decode(f.value);
      const printable = /^[\x09\x0a\x0d\x20-\x7e]+$/.test(text) && text.length < 80;
      extra = printable ? ` str=${JSON.stringify(text)}` : (inner.length ? ` msg[${inner.length}]` : ` bytes=${f.value.length}`);
      rows.push({ depth, field: f.field, wire, extra });
      if (inner.length && depth < 2 && !printable) {
        for (const child of summarize(f.value, depth + 1)) rows.push(child);
      }
    } else if (f.wire === 0) {
      rows.push({ depth, field: f.field, wire, extra: ` n=${f.value}` });
    } else {
      rows.push({ depth, field: f.field, wire, extra });
    }
  }
  return rows;
}

const cred = await readVaultAccountCredential('devin', 'p.devin');
if (!cred.raw) {
  console.error('no p.devin cred');
  process.exit(1);
}
const apiKey = devinApiKeyFromCred(cred.raw);
const server = (devinServerUrlFromCred(cred.raw) || DEVIN_DEFAULT_SERVER).replace(/\/+$/, '');

const encStr = (n, s) => encodeField(n, 2, s);
const encMsg = (n, m) => encodeField(n, 2, m);
const protoReq = encMsg(1, concat(
  encStr(1, 'devin-cli'),
  encStr(2, '3000.10.21'),
  encStr(3, apiKey),
  encStr(4, 'en'),
));

for (const ct of ['application/json', 'application/proto']) {
  const res = await fetch(`${server}${DEVIN_MODELS_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': ct,
      'Connect-Protocol-Version': '1',
      'User-Agent': 'asx-devin/0.3.0',
    },
    body: ct.includes('json')
      ? JSON.stringify({ metadata: { apiKey, ideName: 'devin', ideVersion: '0.0.0', extensionName: 'devin', extensionVersion: '0.0.0', locale: 'en' } })
      : protoReq,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  console.log(JSON.stringify({
    ct,
    status: res.status,
    respCt: res.headers.get('content-type'),
    n: buf.length,
    preview: ct.includes('json') ? buf.subarray(0, 120).toString('utf8') : buf.subarray(0, 24).toString('hex'),
  }));
  if (!ct.includes('json') && res.ok && buf.length) {
    const rows = summarize(buf).slice(0, 80);
    for (const r of rows) {
      console.log(`${'  '.repeat(r.depth)}f${r.field} ${r.wire}${r.extra}`);
    }
  }
}
