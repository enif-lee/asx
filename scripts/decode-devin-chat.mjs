import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeFields } from '../src/proxy/adapters/cursor-proto.ts';
import { protoChatToJson, parseDevinRequestBody } from '../src/gateway/devin-rpc.ts';
import { parseModelRoute, buildVirtualModels } from '../src/gateway/models.ts';

const file = path.join(os.homedir(), 'Library/Application Support/asx/devin-last-chat.bin');
const raw = fs.readFileSync(file);
console.log('n', raw.length, 'hex', raw.subarray(0, 16).toString('hex'));

function walk(buf, prefix = '', depth = 0) {
  if (depth > 4) return;
  for (const f of decodeFields(buf)) {
    if (f.wire === 2 && f.value instanceof Uint8Array) {
      const text = new TextDecoder().decode(f.value);
      const printable = /^[\x09\x0a\x0d\x20-\x7e]+$/.test(text) && text.length < 160;
      console.log(`${prefix}f${f.field} len=${f.value.length}${printable ? ' ' + JSON.stringify(text) : ''}`);
      if (!printable) {
        try { walk(f.value, prefix + '  ', depth + 1); } catch {}
      }
    } else if (f.wire === 0) {
      console.log(`${prefix}f${f.field} var=${f.value}`);
    } else {
      console.log(`${prefix}f${f.field} w${f.wire}`);
    }
  }
}
walk(raw);
const json = protoChatToJson(raw);
const parsed = parseDevinRequestBody(raw, 'application/proto');
console.log('protoChatToJson', JSON.stringify(json).slice(0, 800));
console.log('parseBody', JSON.stringify(parsed).slice(0, 800));
const route = parseModelRoute(json.model || parsed.model || '', undefined, buildVirtualModels());
console.log('route', route);
