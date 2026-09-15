const GW = process.env.ASX_GATEWAY_URL || 'http://127.0.0.1:8080';
const res = await fetch(`${GW}/exa.api_server_pb.ApiServerService/GetChatMessage`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'connect-protocol-version': '1',
    'X-ASX-Profile': 'p.devin',
  },
  body: JSON.stringify({
    modelOrAlias: { model: 'p.devin Claude Opus 5' },
    messages: [{ role: 'user', content: 'Reply with the single word PONG and nothing else.' }],
  }),
});
const text = await res.text();
console.log(JSON.stringify({ status: res.status, ct: res.headers.get('content-type'), body: text.slice(0, 600) }));
