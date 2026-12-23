/**
 * Opening a share link. On the site the program is added to the visitor's history
 * (`sharedProgram`). In an iframe there is no history: it goes into a storage namespace of its own
 * (`shareId`), written before the IDE is mounted, so the visitor's changes are there next time.
 */
import type { IdeHandle, SharedProgram } from '../../ide';
import { confirmDialog } from '../../ide/dialog';
import { h } from '../../ide/dom';
import { validFileName } from '../../ide/files';
import { language } from '../../ide/languages';
import { keys, openStore } from '../../ide/storage';
import { shareId, sourceFileName, unpackExtras, unpackProgram, type Program, type ShareLink } from './links';
import { fetchSource } from './sources';

export interface Opened {
  problemId: string;
  program: Program;
  /** What it is, for the bar: "main.py from a GitHub gist". */
  what: string;
  /** The shared file is newer than the one the visitor's changed copy came from. */
  newer: boolean;
  /** The file could not be fetched, so this is the copy from last time. */
  offline: string;
}

const PLACES = { gist: 'a GitHub gist', github: 'GitHub', drive: 'Google Drive' } as const;

async function fetchProgram(link: ShareLink, site: string): Promise<Program> {
  if (link.kind === 'code') return unpackProgram(link.payload);
  const [file, extras] = await Promise.all([fetchSource(link.source, site), link.extras ? unpackExtras(link.extras) : {}]);
  return { lang: link.lang, code: file.code, ...extras };
}

const bytesOf = (p: Program) => (p.files ?? []).filter(([name]) => validFileName(name) === null).map(([name, text]) => ({ name, data: new TextEncoder().encode(text) }));

const describe = (link: ShareLink, p: Program) => (link.kind === 'code' ? `${language(p.lang).label} program` : `${sourceFileName(link.source) || 'a program'} from ${PLACES[link.source.kind]}`);

/** What the link shares, for the history. Rejects, in words, if it cannot be had. */
export async function sharedProgram(link: ShareLink, site: string): Promise<SharedProgram> {
  const p = await fetchProgram(link, site);
  return { language: p.lang, code: p.code, input: p.input, files: bytesOf(p), key: shareId(link), what: link.kind === 'code' ? 'from a link' : describe(link, p) };
}

/** For an iframe: fetches what the link shares and puts it in the browser's store. Throws, in words, if it cannot. */
export async function openShared(link: ShareLink, site: string): Promise<Opened> {
  const problemId = shareId(link);
  const store = await openStore();
  const k = keys(problemId);
  // The shared version the visitor's copy came from.
  const originKey = `${problemId}:shared`;
  const origin = await store.get<Program>(originKey);
  let program: Program;
  let offline = '';
  try {
    program = await fetchProgram(link, site);
  } catch (e) {
    if (!origin) throw e;
    program = origin;
    offline = (e as Error).message;
  }
  const mine = await store.get<string>(k.code(program.lang));
  const changed = !!origin && mine !== undefined && mine !== origin.code;
  const newer = changed && origin.code !== program.code;
  if (!changed) await Promise.all([store.set(k.code(program.lang), program.code), store.set(originKey, program)]);
  if (!origin) await Promise.all([store.set(k.input, program.input ?? ''), store.set(k.files, bytesOf(program))]);
  return { problemId, program, what: describe(link, program), newer, offline };
}

/** Back to the shared version, in the editor and in the store. */
async function startAgain(ide: IdeHandle, o: Opened): Promise<void> {
  await ide.setLanguage(o.program.lang);
  ide.setCode(o.program.code);
  ide.setInput(o.program.input ?? '');
  ide.setBreakpoints([]);
  ide.deleteFiles();
  for (const f of bytesOf(o.program)) ide.setFile(f.name, f.data, true);
  // Stored now, not when the editor next saves: a reload straight afterwards must not find the old copy.
  const store = await openStore();
  await Promise.all([store.set(keys(o.problemId).code(o.program.lang), o.program.code), store.set(`${o.problemId}:shared`, o.program)]);
}

/** The strip above a shared program in an iframe: what it is, the way back to the original, and to the site. */
export function sharedBar(o: Opened, ide: () => IdeHandle, root: HTMLElement): HTMLElement {
  const note = h('span', { class: 'shared-note' });
  const again = h('button', { class: 'share-btn share-small' });
  const label = (newer: boolean) => {
    note.textContent = newer ? 'The shared version has changed since you opened it.' : '';
    note.classList.toggle('shared-newer', newer);
    again.textContent = newer ? 'Get the new version' : 'Start again';
  };
  label(o.newer);
  if (o.offline) note.textContent = `This is the copy from last time. ${o.offline}`;
  again.addEventListener('click', () => {
    void confirmDialog(root, 'Go back to the shared version?', 'Your changes to this program, its Test Input and its data files will be lost.', 'Start again').then(async (yes) => {
      if (!yes) return;
      await startAgain(ide(), o);
      label(false);
    });
  });
  const full = new URL(location.href);
  // Built by hand: URLSearchParams would re-encode the rest of the query.
  full.search = full.search.slice(1).split('&').filter((p) => p && !/^embed(=|$)/.test(p)).join('&');
  return h('div', { class: 'shared-bar' },
    h('span', { class: 'shared-what' }, h('b', {}, o.what)),
    note,
    h('span', { class: 'shared-space' }),
    again,
    h('a', { href: full.href, target: '_blank', rel: 'noopener' }, 'Open in MultiCoder ↗'),
  );
}

export function failedBar(message: string, embed: boolean): HTMLElement {
  return h('div', { class: 'shared-bar shared-failed', role: 'alert' },
    h('span', {}, h('b', {}, 'The shared program could not be opened. '), message, embed ? '' : ' Your last program is open instead; if you have opened this one before, it is in your History.'),
    h('span', { class: 'shared-space' }),
    h('button', { class: 'share-btn share-small', onclick: () => location.reload() }, 'Try again'),
  );
}

