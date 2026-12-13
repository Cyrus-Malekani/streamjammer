import { createRelayServer } from './relay.mjs';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);

const { httpServer } = createRelayServer();
httpServer.listen(PORT, HOST, () => {
  console.log(`[korpikorv-relay] listening on http://${HOST}:${PORT}`);
});
