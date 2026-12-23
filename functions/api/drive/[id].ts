/**
 * Cloudflare Pages Function: GET /api/drive/<file id>, the text of a publicly shared Google Drive
 * file. Drive sends no CORS headers, so a page cannot fetch it directly. (GitHub does, and is.)
 *
 * It fetches from Drive alone, by id, so it is not an open proxy; nothing is stored beyond a
 * minute's cache, which is there so that a class opening one link asks Drive once. The dev and
 * preview servers run this same function (vite.config.ts).
 *
 *   403: Drive asked for a sign-in (not shared with "Anyone with the link")
 *   404: no such file        413: too large to be a program
 */
const MAX = 500_000;

interface Context {
  request: Request;
  params: { id?: string | string[] };
}

const HEADERS = { 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' };
const refuse = (status: number, why: string) => new Response(why, { status, headers: { ...HEADERS, 'Cache-Control': 'no-store' } });

export async function onRequestGet({ request, params }: Context): Promise<Response> {
  const id = String(params.id ?? '');
  if (!/^[\w-]{10,100}$/.test(id)) return refuse(400, 'Not a Drive file id');
  // Cloudflare's own cache (absent in the dev server).
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  const key = new URL(`/api/drive/${id}`, request.url).href;
  const hit = await cache?.match(key);
  if (hit) return hit;

  let r: Response;
  try {
    r = await fetch(`https://drive.usercontent.google.com/download?id=${id}&export=download`);
  } catch {
    return refuse(502, 'Could not reach Google Drive');
  }
  if (r.status === 404) return refuse(404, 'No such file');
  if (r.status === 401 || r.status === 403) return refuse(403, 'Not shared publicly');
  if (!r.ok) return refuse(502, `Google Drive answered ${r.status}`);
  // Only a real download has this. Without it Drive sent a web page: its sign-in page, usually.
  const disposition = r.headers.get('Content-Disposition');
  if (!disposition) {
    const signIn = new URL(r.url || 'https://drive.google.com').hostname === 'accounts.google.com';
    return signIn ? refuse(403, 'Not shared publicly') : refuse(413, 'Too large, or not a file to download');
  }
  if (Number(r.headers.get('Content-Length') ?? 0) > MAX) return refuse(413, 'Too large');
  const body = await r.arrayBuffer();
  if (body.byteLength > MAX) return refuse(413, 'Too large');

  const res = new Response(body, {
    headers: {
      ...HEADERS,
      // Never a page of this site's own, whatever the file holds.
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment',
      'Cache-Control': 'public, max-age=60',
      'X-File-Name': encodeURIComponent(fileName(disposition)),
      'Access-Control-Expose-Headers': 'X-File-Name',
    },
  });
  await cache?.put(key, res.clone());
  return res;
}

/** The name in a Content-Disposition header: the UTF-8 form if there is one. */
export function fileName(disposition: string): string {
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (utf8) {
    try {
      return decodeURIComponent(utf8[1]!.trim());
    } catch {
      // fall through to the plain form
    }
  }
  return /filename="([^"]*)"/i.exec(disposition)?.[1] ?? '';
}
