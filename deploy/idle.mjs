// A socket whose page sends nothing, as in a throttled background tab, must
// outlive nginx's 60 s proxy timeout. Only the relay's pings keep it open.
// Needs Node 22+ (built-in WebSocket); no dependencies.
const base = process.argv[2] ?? 'http://localhost';
const seconds = Number(process.argv[3] ?? 75);
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

// A fresh code each run: the relay keeps a claimed one reserved for its host.
const room = `idle-${Math.random().toString(36).slice(2, 10)}`;
const started = Date.now();
const elapsed = () => Math.round((Date.now() - started) / 1000);
const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?room=${room}&action=create`);
ws.addEventListener('error', () => fail(`WebSocket failed after ${elapsed()} s`));
ws.addEventListener('close', (event) => fail(`closed after ${elapsed()} s (code ${event.code})`));
ws.addEventListener('message', (event) => {
  if (JSON.parse(String(event.data)).t !== 'pong') return;
  console.log(`ok: open after ${elapsed()} s of silence`);
  process.exit(0);
});

// Prove the connection still carries data in both directions.
setTimeout(() => {
  ws.send(JSON.stringify({ t: 'ping', ts: Date.now() }));
  setTimeout(() => fail('relay did not answer'), 5000);
}, seconds * 1000);
