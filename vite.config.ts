import { defineConfig } from 'vite';
import './server/load-env.mjs';
import { readConfig } from './server/config.mjs';

const config = readConfig();
const relay = `127.0.0.1:${config.port}`;

export default defineConfig({
  // Relative base so the built site works at a domain root or any subpath.
  base: './',
  define: {
    __APP_NAME__: JSON.stringify(config.appName),
    __ROOM_PREFIX__: JSON.stringify(config.roomPrefix),
    __PAUSED_MESSAGE__: JSON.stringify(config.pausedMessage),
    __MAX_CLIP_SECONDS__: JSON.stringify(config.maxClipSeconds),
  },
  plugins: [
    {
      name: 'app-name',
      transformIndexHtml: (html) => html.replaceAll('%APP_NAME%', config.appName),
    },
  ],
  server: {
    proxy: {
      '/ws': { target: `ws://${relay}`, ws: true },
      '/api': { target: `http://${relay}` },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
