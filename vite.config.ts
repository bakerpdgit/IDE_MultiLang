import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { quietLogger } from './vite.logger.ts';

// The standalone site: the IDE page and the Help page. Workers are ES modules (the Python worker
// imports Pyodide with import()). No cross-origin isolation headers: nothing here needs them.
export default defineConfig({
  // Relative URLs, so the built site also works from a sub-folder.
  base: './',
  customLogger: quietLogger(),
  server: { port: 3000, strictPort: true },
  preview: { port: 3000, strictPort: true },
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    outDir: 'dist',
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        help: resolve(import.meta.dirname, 'help.html'),
      },
    },
  },
});
