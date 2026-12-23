import { defineConfig, type Connect, type Plugin } from 'vite';
import { resolve } from 'node:path';
import { quietLogger } from './vite.logger.ts';
import { onRequestGet } from './functions/api/drive/[id].ts';

/** /api/drive/<id> in the dev and preview servers: the function Cloudflare Pages runs. */
function driveFunction(): Plugin {
  const handler: Connect.NextHandleFunction = (req, res, next) => {
    const id = /^\/api\/drive\/([^/?]+)/.exec(req.url ?? '')?.[1];
    if (!id) return next();
    void onRequestGet({ request: new Request(`http://localhost${req.url}`), params: { id } }).then(async (r) => {
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(new Uint8Array(await r.arrayBuffer()));
    }, next);
  };
  return {
    name: 'drive-function',
    configureServer: (s) => void s.middlewares.use(handler),
    configurePreviewServer: (s) => void s.middlewares.use(handler),
  };
}

// The standalone site: the IDE page and the Help page. Workers are ES modules (the Python worker
// imports Pyodide with import()). No cross-origin isolation headers: nothing here needs them.
export default defineConfig({
  // Relative URLs, so the built site also works from a sub-folder.
  base: './',
  plugins: [driveFunction()],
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
