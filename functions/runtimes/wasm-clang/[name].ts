/**
 * Cloudflare Pages Function: serves clang (30 MB) and lld (19 MB), which are larger than the 25 MiB
 * Pages allows for a static file, by streaming them from a GitHub release (cached at the edge for a
 * year). Every other file in this folder (memfs, sysroot.tar, the licences) is passed through to
 * the static site.
 *
 * Locally, `scripts/copy-runtimes.mjs` puts the same two files in public/runtimes/wasm-clang/, so the
 * dev server needs none of this.
 */
const RELEASE = 'https://github.com/bakerpdgit/CppEditor/releases/download/Toolchain-v1';
const SOURCES: Record<string, string> = { clang: `${RELEASE}/clang`, lld: `${RELEASE}/lld` };

interface Context {
  request: Request;
  params: { name?: string | string[] };
  next(): Promise<Response>;
}

export async function onRequest({ request, params, next }: Context): Promise<Response> {
  const name = String(params.name ?? '');
  const upstream = SOURCES[name];
  if (!upstream) return next();
  const r = await fetch(upstream, {
    method: request.method === 'HEAD' ? 'HEAD' : 'GET',
    // Cloudflare's own cache: hold the release files for a year, never cache failures.
    cf: { cacheTtlByStatus: { '200-299': 31536000, '404': 0, '500-599': 0 }, cacheEverything: true },
  } as RequestInit);
  if (!r.ok) return new Response(`Could not fetch ${name} (upstream ${r.status})`, { status: 502 });
  return new Response(request.method === 'HEAD' ? null : r.body, {
    status: 200,
    headers: {
      'Content-Type': 'application/wasm',
      'Cache-Control': 'public, max-age=31536000, immutable',
      // The IDE can be embedded on another site and load its runtimes from here.
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  });
}
