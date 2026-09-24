#!/usr/bin/env node
// Transparent capture relay in front of the gateway: forwards every request
// (headers + streaming body) and writes each request body to a directory.
//
//   node scripts/capture-relay.mjs <dir> [port]   (default gateway 127.0.0.1:8080)
//
// Prints `listening <port>` once ready. Point a harness launch at
// http://127.0.0.1:<port> (planHostAgentLaunch gatewayUrl) to record what it sends.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] || fs.mkdtempSync('/tmp/asx-cap-');
const port = Number(process.argv[3] || 0);
const target = new URL(process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080');
fs.mkdirSync(dir, { recursive: true });
let n = 0;

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const id = String(++n).padStart(4, '0');
    const base = path.join(dir, `${id}-${req.method}-${(req.url || '/').split('?')[0].replace(/[^a-z0-9]+/gi, '_').slice(0, 60)}`);
    fs.writeFileSync(`${base}.json`, raw);
    fs.writeFileSync(`${base}.meta.json`, JSON.stringify({ url: req.url, method: req.method, headers: req.headers, at: Date.now() }, null, 2));
    const up = http.request({
      host: target.hostname, port: target.port, method: req.method, path: req.url,
      headers: { ...req.headers, host: `${target.hostname}:${target.port}` },
    }, (ur) => {
      res.writeHead(ur.statusCode || 502, ur.headers);
      const out = fs.createWriteStream(`${base}.resp`);
      out.write(`${ur.statusCode}\n`);
      ur.on('data', (d) => { out.write(d); res.write(d); });
      ur.on('end', () => { out.end(); res.end(); });
    });
    up.on('error', (e) => { res.writeHead(502); res.end(String(e)); });
    up.end(raw);
  });
});
server.listen(port, '127.0.0.1', () => console.log(`listening ${server.address().port} ${dir}`));
