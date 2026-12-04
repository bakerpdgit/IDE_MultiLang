/**
 * Starts a module worker. A page may only start a worker from its own origin, so when the IDE's
 * script was loaded from another site (an embed pointing at this site's hosted copy), the worker
 * is started from a same-origin `blob:` that imports the real script — which then needs CORS,
 * as every runtime file does when embedded across origins.
 */
export function startWorker(url: string): Worker {
  const abs = new URL(url, import.meta.url);
  if (abs.origin === location.origin) return new Worker(abs, { type: 'module' });
  const blob = new Blob([`import ${JSON.stringify(abs.href)};`], { type: 'text/javascript' });
  return new Worker(URL.createObjectURL(blob), { type: 'module' });
}
