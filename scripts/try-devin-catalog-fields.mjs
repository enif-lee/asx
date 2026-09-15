#!/usr/bin/env node
// Find which ClientModelConfig string field populates ACP model uids.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { concat, encodeField } from '../src/proxy/adapters/cursor-proto.ts';
import { encodeTeamSettingsProto, encodeUserStatusProto } from '../src/gateway/devin-rpc.ts';
import { planHostAgentLaunch } from '../src/gateway/launch.ts';
import { listAccounts } from '../src/storage/account-store.ts';

const encStr = (n, s) => encodeField(n, 2, s);
const encMsg = (n, m) => encodeField(n, 2, m);
const LABEL = 'asx probe model';
const SLUG = 'asx-probe-model';

function catalog(fields) {
  return encMsg(1, concat(...fields.map(([n, s]) => encStr(n, s))));
}

function runOn(plan, args, timeoutMs = 12_000) {
  return new Promise((resolve) => {
    const child = spawn(plan.command, args, { env: plan.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const t = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, out: out.replace(/\s+/g, ' ').slice(0, 360) });
    });
  });
}

async function serve(protoBytes, extraEnv = {}) {
  const server = http.createServer(async (req, res) => {
    const url = String(req.url || '');
    for await (const _ of req) { /* drain */ }
    let body = new Uint8Array();
    if (url.includes('GetUserStatus')) body = encodeUserStatusProto();
    else if (url.includes('GetCliTeamSettings')) body = encodeTeamSettingsProto([LABEL]);
    else if (url.includes('GetCliModelConfigs')) body = protoBytes;
    res.writeHead(200, { 'content-type': 'application/proto', 'connect-protocol-version': '1' });
    res.end(Buffer.from(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const acct = listAccounts().find((a) => a.provider === 'devin') || listAccounts()[0];
  const plan = await planHostAgentLaunch(acct.name, 'devin', [], {
    gatewayUrl: `http://127.0.0.1:${server.address().port}`,
    installCursorAgentLocal: false,
  });
  Object.assign(plan.env, extraEnv);
  plan.env.DEVIN_MODEL = SLUG;
  const listed = await runOn(plan, ['models', 'list']);
  let pong = null;
  if (listed.code === 0 && !/decode error|invalid wire/i.test(listed.out)) {
    pong = await runOn(plan, ['-p', 'PONG', '--permission-mode', 'dangerous'], 15_000);
  }
  plan.cleanup();
  server.close();
  return { listed, pong };
}

const alias = encMsg(1, concat(encStr(1, LABEL), encMsg(2, encStr(1, SLUG))));
const trials = [
  ['f1', catalog([[1, LABEL]])],
  ['f1+f5', catalog([[1, LABEL], [5, SLUG]])],
  ['f1+f8', catalog([[1, LABEL], [8, SLUG]])],
  ['f1+alias', alias],
  ['f1+alias+f5', encMsg(1, concat(encStr(1, LABEL), encMsg(2, encStr(1, SLUG)), encStr(5, SLUG)))],
];
for (const extra of [27, 28, 29, 30, 31, 32]) {
  trials.push([`f1+f${extra}`, catalog([[1, LABEL], [extra, SLUG]])]);
}

for (const [name, bytes] of trials) {
  const { listed, pong } = await serve(bytes);
  const listOk = listed.code === 0 && !/decode error|invalid wire/i.test(listed.out);
  const avail = (pong?.out || '').match(/Available:([^}]*)/)?.[1]?.trim() || '';
  const hasSlug = (pong?.out || listed.out).includes(SLUG);
  console.log(`${listOk ? 'OK' : 'NO'} ${name} list=${listed.code} hasSlug=${hasSlug} avail=${JSON.stringify(avail.slice(0, 80))} pong=${(pong?.out || listed.out).slice(0, 160)}`);
}
