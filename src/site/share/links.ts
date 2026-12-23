/**
 * Share links: what they look like, how they are made and how they are read. No DOM, no network.
 *
 *   #code=<payload>                              the program itself is in the link
 *   ?lang=python&gist=<user>/<id>/<file>         a file in a gist
 *   ?lang=python&github=<owner>/<repo>/<branch>/<path>
 *   ?lang=python&drive=<file id>&name=main.py    a publicly shared Google Drive file
 *
 * A link to a hosted file may add #with=<payload>: the Test Input and data files to go with it.
 * `?embed` (any of them) shows the editor without the site's header, for an iframe.
 *
 * Programs travel in the fragment, which browsers never send to a server: no server's limit on the
 * length of an address applies, and no log holds a student's program.
 */
import type { LangId } from '../../ide/runner/protocol';

/** Links up to this long can be pasted anywhere. */
export const LINK_COMFORTABLE = 2_000;
/** Past this too many places (email, chat, learning platforms) cut a link short. */
export const LINK_MAX = 8_000;
/** An iframe's address is never pasted into a chat, so it may be much longer. */
export const EMBED_MAX = 50_000;
/** The most a link may unpack to: a small link must not be able to fill the memory. */
const UNPACKED_MAX = 4 * 1024 * 1024;

export interface Extras {
  /** The Test Input. */
  input?: string;
  /** Data files (text only), as [name, text]. */
  files?: [string, string][];
}
export interface Program extends Extras {
  lang: LangId;
  code: string;
}

export type Source =
  | { kind: 'gist'; user: string; id: string; file: string }
  /** `path` is owner/repo/branch/path: a branch may itself contain a slash. */
  | { kind: 'github'; path: string }
  | { kind: 'drive'; id: string; name?: string };

export type ShareLink = { kind: 'code'; payload: string } | { kind: 'hosted'; source: Source; lang: LangId; extras?: string };

const EXTENSIONS: Record<string, LangId> = {
  py: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript', java: 'java',
  cpp: 'cpp', cc: 'cpp', cxx: 'cpp', cs: 'csharp', vb: 'vb',
};
const LANG_IDS = new Set<string>(Object.values(EXTENSIONS));
const isLang = (x: unknown): x is LangId => typeof x === 'string' && LANG_IDS.has(x);

/** The language a file name says it is in, or null. */
export function languageOfFile(name: string): LangId | null {
  const m = /\.([a-z]+)$/i.exec(name.trim());
  return (m && EXTENSIONS[m[1]!.toLowerCase()]) || null;
}

// ── the payload ──

async function through(bytes: Uint8Array<ArrayBuffer>, stream: CompressionStream | DecompressionStream, max = Infinity): Promise<Uint8Array<ArrayBuffer>> {
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      void reader.cancel();
      throw new Error('too large');
    }
    chunks.push(value as Uint8Array<ArrayBuffer>);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

async function pack(value: unknown): Promise<string> {
  const bytes = await through(new TextEncoder().encode(JSON.stringify(value)), new CompressionStream('deflate'));
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function unpack(payload: string): Promise<Record<string, unknown>> {
  let v: unknown;
  try {
    const bytes = Uint8Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    v = JSON.parse(new TextDecoder().decode(await through(bytes, new DecompressionStream('deflate'), UNPACKED_MAX)));
  } catch {
    throw new Error('The link is damaged: part of it may have been cut off when it was copied.');
  }
  if (!v || typeof v !== 'object') throw new Error('The link is damaged.');
  if ((v as { v?: unknown }).v !== 1) throw new Error('The link was made by a newer version of MultiCoder. Reload the page and try again.');
  return v as Record<string, unknown>;
}

const extrasOf = (e: Extras) => ({ ...(e.input ? { i: e.input } : {}), ...(e.files?.length ? { f: e.files } : {}) });

function readExtras(v: Record<string, unknown>): Extras {
  const files = Array.isArray(v.f)
    ? v.f.filter((x): x is [string, string] => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'string')
    : [];
  return { input: typeof v.i === 'string' ? v.i : undefined, files };
}

export const packProgram = (p: Program): Promise<string> => pack({ v: 1, l: p.lang, c: p.code, ...extrasOf(p) });

export async function unpackProgram(payload: string): Promise<Program> {
  const v = await unpack(payload);
  if (!isLang(v.l) || typeof v.c !== 'string') throw new Error('The link is damaged.');
  return { lang: v.l, code: v.c, ...readExtras(v) };
}

export const unpackExtras = async (payload: string): Promise<Extras> => readExtras(await unpack(payload));

// ── links ──

/** Percent-encoded for a query, leaving the slashes readable. */
const enc = (s: string) => encodeURIComponent(s).replace(/%2F/g, '/');

/** A link with the program inside. `site` is the site's own address, ending in a slash. */
export async function codeLink(site: string, p: Program, embed = false): Promise<string> {
  return `${site}${embed ? '?embed' : ''}#code=${await packProgram(p)}`;
}

/** A link to a program kept on GitHub or Google Drive. */
export async function hostedLink(site: string, source: Source, lang: LangId, extras: Extras = {}, embed = false): Promise<string> {
  const where =
    source.kind === 'gist' ? `gist=${enc(`${source.user}/${source.id}/${source.file}`)}`
    : source.kind === 'github' ? `github=${enc(source.path)}`
    : `drive=${enc(source.id)}${source.name ? `&name=${enc(source.name)}` : ''}`;
  const more = extrasOf(extras);
  const hash = Object.keys(more).length ? `#with=${await pack({ v: 1, ...more })}` : '';
  return `${site}?${embed ? 'embed&' : ''}lang=${lang}&${where}${hash}`;
}

/** What a page address shares, or null when it is not a share link. */
export function readLink(search: string, hash: string): ShareLink | null {
  const code = /^#code=(.+)$/.exec(hash);
  if (code) return { kind: 'code', payload: code[1]! };
  const q = new URLSearchParams(search);
  const source = readSource(q);
  if (!source) return null;
  const given = q.get('lang');
  const lang = isLang(given) ? given : languageOfFile(sourceFileName(source)) ?? 'python';
  return { kind: 'hosted', source, lang, extras: /^#with=(.+)$/.exec(hash)?.[1] };
}

const DOTS = /(^|\/)\.{1,2}(\/|$)/;

function readSource(q: URLSearchParams): Source | null {
  const gist = /^([\w-]+)\/([0-9a-f]+)\/([^/]+)$/i.exec(q.get('gist') ?? '');
  if (gist && !DOTS.test(gist[3]!)) return { kind: 'gist', user: gist[1]!, id: gist[2]!, file: gist[3]! };
  const github = q.get('github') ?? '';
  if (/^[\w-]+\/[\w.-]+\/[^/]+\/.*[^/]$/.test(github) && !DOTS.test(github)) return { kind: 'github', path: github };
  const drive = q.get('drive') ?? '';
  if (/^[\w-]{10,100}$/.test(drive)) return { kind: 'drive', id: drive, name: q.get('name') || undefined };
  return null;
}

export function sourceFileName(s: Source): string {
  return s.kind === 'gist' ? s.file : s.kind === 'github' ? s.path.split('/').pop()! : s.name ?? '';
}

/** Where a source's bytes are fetched from. Drive sends no CORS headers, so it goes through the site. */
export function sourceAddress(s: Source, site: string): string {
  const path = (p: string) => p.split('/').map(encodeURIComponent).join('/');
  if (s.kind === 'gist') return `https://gist.githubusercontent.com/${s.user}/${s.id}/raw/${path(s.file)}`;
  if (s.kind === 'github') return `https://raw.githubusercontent.com/${path(s.path)}`;
  return `${site}api/drive/${s.id}`;
}

/** The HTML another site pastes in to show the editor. */
export function embedCode(link: string, title: string): string {
  const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return `<iframe src="${attr(link)}" title="${attr(title)}" width="100%" height="600" style="border: 1px solid #ccc; border-radius: 8px" loading="lazy" allow="clipboard-write; fullscreen"></iframe>`;
}

/**
 * The storage namespace of a shared program: each link has its own, so opening one never touches
 * the visitor's own work, and opening it again finds what they did to it. (cyrb53.)
 */
export function shareId(link: ShareLink): string {
  const s = link.kind === 'code' ? link.payload : JSON.stringify([link.lang, link.source.kind, link.source.kind === 'gist' ? [link.source.user, link.source.id, link.source.file] : link.source.kind === 'github' ? link.source.path : link.source.id]);
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `share-${(4294967296 * (2097151 & b) + (a >>> 0)).toString(36)}`;
}
