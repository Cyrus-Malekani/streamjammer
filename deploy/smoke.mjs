// Post-install check through nginx: the page loads and a room can be created.
import WebSocket from '../server/node_modules/ws/wrapper.mjs';

const base = process.argv[2] ?? 'http://localhost';
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const page = await fetch(`${base}/`);
if (!page.ok) fail(`page returned ${page.status}`);

setTimeout(() => fail('relay did not answer'), 5000).unref();
const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?room=smoke&action=create`);
ws.on('error', (err) => fail(err.message));
ws.on('message', (data) => {
  const message = JSON.parse(String(data));
  if (message.t !== 'welcome') return;
  console.log('ok');
  process.exit(0);
});
