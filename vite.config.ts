import { defineConfig } from 'vite';

export default defineConfig({
  // Relative base so the built static site works at https://cyrus.nu/ or any subpath like https://cyrus.nu/korpikorv/
  base: './',
  server: {
    proxy: {
      '/ws': {
        target: 'ws://127.0.0.1:8787',
        ws: true,
      },
      '/api': {
        target: 'http://127.0.0.1:8787',
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
