import './load-env.mjs';
import { readConfig } from './config.mjs';
import { createRelayServer } from './relay.mjs';

const config = readConfig();
const { httpServer } = createRelayServer(config);
httpServer.listen(config.port, config.host, () => {
  console.log(`[relay] listening on http://${config.host}:${config.port}`);
});
