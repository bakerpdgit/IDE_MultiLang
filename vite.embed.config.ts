import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { quietLogger } from './vite.logger.ts';

// The drop-in bundle: mountIDE() as one ES module plus its stylesheet and worker chunks, for
// another site to load. `npm run build` then packs it (scripts/pack-embed.mjs).
export default defineConfig({
  publicDir: false,
  // Worker and asset URLs relative to multicoder.js, wherever it is put.
  base: './',
  customLogger: quietLogger(),
  define: { __MC_EMBED__: 'true' },
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    outDir: 'dist-embed',
    emptyOutDir: true,
    lib: {
      entry: resolve(import.meta.dirname, 'src/ide/index.ts'),
      formats: ['es'],
      fileName: () => 'multicoder.js',
      cssFileName: 'multicoder',
    },
  },
});
