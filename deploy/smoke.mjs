// Post-install check through nginx: the page loads and a room can be created.
// Needs Node 22+ (built-in WebSocket); no dependencies.
const base = process.argv[2] ?? 'http://localhost';
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const page = await fetch(`${base}/`);
if (!page.ok) fail(`page returned ${page.status}`);

setTimeout(() => fail('relay did not answer'), 5000).unref();
const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?room=smoke&action=create`);
ws.addEventListener('error', () => fail('WebSocket connection failed'));
ws.addEventListener('message', (event) => {
  if (JSON.parse(String(event.data)).t !== 'welcome') return;
  console.log('ok');
  process.exit(0);
});
