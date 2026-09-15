#!/usr/bin/env node
// Live Cognition GetChatMessage with a file tool — dump response field numbers only.
import { listAccounts } from '../src/storage/account-store.ts';
import { readVaultCredential } from '../src/docker/credentials.ts';
import { encodeDevinChatRequest, devinResponseEvents } from '../src/proxy/adapters/devin.ts';
import { decodeFields, frameMessage, splitFrames } from '../src/proxy/adapters/cursor-proto.ts';
import { devinApiKeyFromCred, devinServerUrlFromCred, DEVIN_DEFAULT_SERVER, DEVIN_CHAT_PATH } from '../src/providers/devin.ts';

function walk(buf, prefix = '', depth = 0) {
  const rows = [];
  if (depth > 3) return rows;
  for (const f of decodeFields(buf)) {
    if (f.wire === 2 && f.value instanceof Uint8Array) {
      const text = new TextDecoder().decode(f.value);
      const printable = /^[\x09\x0a\x0d\x20-\x7e]+$/.test(text) && text.length < 100;
      rows.push(`${prefix}f${f.field} len ${f.value.length}${printable ? ` ${JSON.stringify(text)}` : ''}`);
      if (!printable && f.value.length < 2000) {
        try { rows.push(...walk(f.value, `${prefix}  `, depth + 1)); } catch {}
      }
    } else if (f.wire === 0) {
      rows.push(`${prefix}f${f.field} var ${f.value}`);
    } else {
      rows.push(`${prefix}f${f.field} w${f.wire}`);
    }
  }
  return rows;
}

const acct = listAccounts().find((a) => a.provider === 'devin');
if (!acct?.vaultUser) {
  console.error('no vault devin account');
  process.exit(1);
}
const cred = await readVaultCredential(acct.vaultUser, 'devin');
if (!cred) {
  console.error('no vault cred');
  process.exit(1);
}
const apiKey = devinApiKeyFromCred(cred);
const server = (devinServerUrlFromCred(cred) || DEVIN_DEFAULT_SERVER).replace(/\/+$/, '');
const body = frameMessage(encodeDevinChatRequest({
  model: 'swe-1-7-lightning',
  messages: [{
    role: 'user',
    content: 'Call the read tool with path package.json. Do not answer in text first.',
  }],
  tools: [{
    name: 'read',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  }],
  stream: true,
}, apiKey, 'swe-1-7-lightning'));

const res = await fetch(`${server}${DEVIN_CHAT_PATH}`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/connect+proto',
    'Connect-Protocol-Version': '1',
    'Connect-Accept-Encoding': 'identity',
  },
  body,
});
const buf = Buffer.from(await res.arrayBuffer());
const { frames, errors } = splitFrames(buf);
const fieldCounts = {};
const sample = [];
for (const fr of frames.slice(0, 40)) {
  const tree = walk(fr.payload);
  for (const f of decodeFields(fr.payload)) {
    const k = `${f.field}/${f.wire}`;
    fieldCounts[k] = (fieldCounts[k] || 0) + 1;
  }
  if (sample.length < 12) sample.push(tree);
}
const evs = frames.flatMap((f) => devinResponseEvents(f.payload));
console.log(JSON.stringify({
  status: res.status,
  n: buf.length,
  frames: frames.length,
  errors,
  fieldCounts,
  sample,
  events: evs.slice(0, 8).map((e) => e.type === 'text' || e.type === 'thinking_delta' ? { type: e.type, n: e.text.length } : e),
}, null, 2));
