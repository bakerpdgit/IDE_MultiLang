/**
 * Programs kept elsewhere: reading the addresses people paste, listing what a GitHub user has, and
 * fetching the file. Listing uses GitHub's API, which allows a network about 60 requests an hour,
 * so only the person sharing ever does it: opening a link fetches the raw file, which has no such limit.
 */
import { sourceAddress, type Source } from './links';

const FILE_MAX = 500_000;

// ── addresses ──

function parseUrl(text: string): { host: string; parts: string[]; url: URL } | null {
  const t = text.trim();
  try {
    const url = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
    return { host: url.hostname.toLowerCase().replace(/^www\./, ''), parts: url.pathname.split('/').filter(Boolean).map(decodeURIComponent), url };
  } catch {
    return null;
  }
}

/** A GitHub username, from `name` or `@name`; null for anything else. */
export function parseUsername(text: string): string | null {
  const t = text.trim().replace(/^@/, '');
  return /^[a-z\d](?:[a-z\d-]{0,38})$/i.test(t) ? t : null;
}

export type GistAddress = { id: string; file?: { user: string; name: string } } | { user: string };

export function parseGistAddress(text: string): GistAddress | null {
  const isId = (s?: string) => !!s && /^[0-9a-f]{20,40}$/i.test(s);
  if (isId(text.trim())) return { id: text.trim() };
  const user = parseUsername(text);
  if (user) return { user };
  const u = parseUrl(text);
  if (!u) return null;
  if (u.host === 'gist.githubusercontent.com') {
    const [owner, id, raw] = u.parts;
    const name = u.parts.at(-1);
    return owner && isId(id) && raw === 'raw' && u.parts.length > 3 ? { id: id!, file: { user: owner, name: name! } } : null;
  }
  if (u.host !== 'gist.github.com') return null;
  if (isId(u.parts[0])) return { id: u.parts[0]! };
  if (isId(u.parts[1])) return { id: u.parts[1]! };
  const owner = u.parts.length === 1 ? parseUsername(u.parts[0]!) : null;
  return owner ? { user: owner } : null;
}

export type RepoAddress = { user: string } | { user: string; repo: string; branch?: string; path: string; isFile: boolean };

export function parseRepoAddress(text: string): RepoAddress | null {
  const user = parseUsername(text);
  if (user) return { user };
  const short = /^([a-z\d-]+)\/([\w.-]+)$/i.exec(text.trim());
  if (short && !/\.(com|org|io|net)$/i.test(short[1]!)) return { user: short[1]!, repo: short[2]!, path: '', isFile: false };
  const u = parseUrl(text);
  if (!u) return null;
  const [owner, rawRepo, ...rest] = u.parts;
  if (!owner) return null;
  const repo = rawRepo?.replace(/\.git$/, '');
  if (u.host === 'raw.githubusercontent.com') {
    // raw addresses are copied from GitHub as …/refs/heads/main/…, as well as …/main/….
    if (rest[0] === 'refs' && rest[1] === 'heads') rest.splice(0, 2);
    return repo && rest.length > 1 ? { user: owner, repo, branch: rest[0], path: rest.slice(1).join('/'), isFile: true } : null;
  }
  if (u.host !== 'github.com') return null;
  if (!repo) return parseUsername(owner) ? { user: owner } : null;
  const [kind, branch, ...path] = rest;
  if ((kind === 'blob' || kind === 'raw' || kind === 'tree') && branch) return { user: owner, repo, branch, path: path.join('/'), isFile: kind !== 'tree' && path.length > 0 };
  return { user: owner, repo, path: '', isFile: false };
}

/** A Drive file's id from its share link, or why the link will not do. */
export function parseDriveAddress(text: string): { id: string } | { problem: string } {
  const u = parseUrl(text);
  if (!text.trim() || !u || !/^(drive|docs|drive\.usercontent)\.google\.com$/.test(u.host)) return { problem: 'That is not a Google Drive link. It should start with https://drive.google.com/' };
  if (u.host === 'docs.google.com' && !u.parts.includes('uc')) return { problem: 'That is a Google Doc, not a code file. Upload the code file itself (such as main.py) to Drive and share that.' };
  if (u.parts.includes('folders')) return { problem: 'That link is to a folder. Open the folder, right-click the code file and copy the link to the file itself.' };
  const at = u.parts.indexOf('d');
  const id = (at >= 0 ? u.parts[at + 1] : null) ?? u.url.searchParams.get('id');
  if (!id || !/^[\w-]{10,100}$/.test(id)) return { problem: 'That link does not name a file. In Drive, right-click the file, then Share → Copy link.' };
  return { id };
}

// ── GitHub's API ──

async function api<T>(path: string): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`https://api.github.com${path}`, { headers: { Accept: 'application/vnd.github+json' } });
  } catch {
    throw new Error('GitHub could not be reached. Check the connection, or whether this network blocks api.github.com.');
  }
  if (r.status === 404) throw new Error('GitHub has nothing public there. Check the spelling, and that it is not private.');
  if (r.status === 403 || r.status === 429)
    throw new Error('GitHub is limiting how often this network can look things up (it allows about 60 an hour). Try again later, or paste the full address of the file itself, which needs no lookup.');
  if (!r.ok) throw new Error(`GitHub answered with an error (${r.status}). Try again in a moment.`);
  return r.json() as Promise<T>;
}

export interface Gist {
  id: string;
  user: string;
  description: string;
  files: string[];
}
interface ApiGist {
  id: string;
  description: string | null;
  owner?: { login: string } | null;
  files: Record<string, unknown>;
}
const toGist = (g: ApiGist): Gist => ({ id: g.id, user: g.owner?.login ?? 'anonymous', description: g.description ?? '', files: Object.keys(g.files) });

export const listGists = async (user: string): Promise<Gist[]> => (await api<ApiGist[]>(`/users/${user}/gists?per_page=100`)).map(toGist);
export const getGist = async (id: string): Promise<Gist> => toGist(await api<ApiGist>(`/gists/${id}`));

export interface Repo {
  name: string;
  description: string | null;
  default_branch: string;
}
export const listRepos = (user: string): Promise<Repo[]> => api<Repo[]>(`/users/${user}/repos?per_page=100&sort=pushed`);
export const getRepo = (user: string, repo: string): Promise<Repo> => api<Repo>(`/repos/${user}/${encodeURIComponent(repo)}`);

export interface Entry {
  name: string;
  path: string;
  type: 'file' | 'dir';
}
export async function listFolder(user: string, repo: string, branch: string, path: string): Promise<Entry[]> {
  const at = path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  const got = await api<{ name: string; path: string; type: string }[] | object>(`/repos/${user}/${encodeURIComponent(repo)}/contents/${at}?ref=${encodeURIComponent(branch)}`);
  if (!Array.isArray(got)) throw new Error('That is a file, not a folder.');
  return got
    .filter((e): e is Entry => e.type === 'file' || e.type === 'dir')
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'dir' ? -1 : 1));
}

// ── the file ──

export interface Fetched {
  code: string;
  /** The file's name, when the server says (Drive's address does not). */
  name?: string;
}

/** Fetches a shared program: the same call checks a link before it is offered and opens it afterwards. */
export async function fetchSource(source: Source, site: string): Promise<Fetched> {
  const place = source.kind === 'drive' ? 'Google Drive' : 'GitHub';
  let r: Response;
  try {
    // no-cache: ask again, so an edited file is seen as soon as its host serves it.
    r = await fetch(sourceAddress(source, site), { cache: 'no-cache' });
  } catch {
    throw new Error(`${place} could not be reached. Check the connection and try again.`);
  }
  if (r.status === 403 && source.kind === 'drive')
    throw new Error('Google Drive asked for a sign-in, so the file is not shared publicly. In Drive, set General access to “Anyone with the link”. (Some school accounts do not allow that: use a personal account or GitHub instead.)');
  if (r.status === 404) throw new Error(`${place} has no such file. It may have been moved, renamed, deleted or made private.`);
  if (r.status === 413) throw new Error('That file is too large to be a program (over 500 KB).');
  if (!r.ok) throw new Error(`${place} answered with an error (${r.status}). Try again in a moment.`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length > FILE_MAX) throw new Error('That file is too large to be a program (over 500 KB).');
  let code: string;
  try {
    code = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    code = '\0';
  }
  if (code.includes('\0')) throw new Error('That file is not plain text, so it cannot be a program.');
  const name = r.headers.get('X-File-Name');
  return { code: code.replace(/\r\n?/g, '\n'), name: name ? decodeURIComponent(name) : undefined };
}
