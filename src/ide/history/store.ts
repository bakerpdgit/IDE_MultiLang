/**
 * The visitor's recent programs. Each is one program in one language with its Test Input, kept data
 * files and breakpoints; there are no file names. A small index (language, time, a line to know it
 * by) is stored apart from the programs themselves, newest first, and cut to the number the visitor
 * chose to keep.
 *
 * Two tabs may be open at once (a share link usually opens a second), so the index is only ever
 * changed inside one database transaction (`Store.update`), never read, changed and written back.
 */
import type { KeptFile } from '../files';
import type { LangId } from '../runner/protocol';
import { SETTINGS, keys, type Store } from '../storage';

export interface Program {
  code: string;
  input: string;
  files: KeptFile[];
  breakpoints: number[];
}

export interface HistoryItem {
  id: string;
  lang: LangId;
  /** When it was last changed or run (ms); under a day after 1970 means "before the history began". */
  time: number;
  /** When it was last on screen: choosing a language goes back to the one last used. */
  used: number;
  /** A line of the program to know it by. */
  preview: string;
  /**
   * It came from a share link: which one, and what it was called. `original`: the program as shared
   * is kept beside it, to go back to. `link`: where to fetch it afresh, if it is hosted.
   */
  shared?: { key: string; what: string; original?: boolean; link?: string };
  /** Still exactly as it was shared. */
  untouched?: boolean;
}

export const KEEP_CHOICES = [10, 20, 50, 100] as const;
export const KEEP_DEFAULT = 20;

/** Newest first, the oldest dropped; `spare` (the program on screen) is never dropped. */
export function trim(items: HistoryItem[], keep: number, spare?: string): { kept: HistoryItem[]; dropped: HistoryItem[] } {
  const sorted = [...items].sort((a, b) => b.time - a.time);
  const kept = sorted.filter((x, i) => i < keep || x.id === spare);
  return { kept, dropped: sorted.filter((x) => !kept.includes(x)) };
}

/** Lines every program of its language has, which say nothing about this one. */
const BOILERPLATE = /^(#include|#pragma|import\b|from\b|using\b|package\b|imports\b|namespace\b|(public |internal |static |final )*(class|module)\b|end\b|(public |private )?(static )?(void |int |sub |async |task )+main\b|(const|let|var) \w+ = require|["'`*/{}()[\];\s]*$)/i;

export function previewOf(code: string): string {
  const lines = code.slice(0, 20_000).split('\n').map((l) => l.trim());
  return (lines.find((l) => l && !BOILERPLATE.test(l)) ?? lines.find(Boolean) ?? 'Empty program').slice(0, 100);
}

/** "Today 14:05", "Yesterday 09:30", "3 Dec 16:20". */
export function timeLabel(time: number, now = Date.now()): string {
  if (time < 86_400_000) return 'Earlier';
  const d = new Date(time);
  const clock = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  if (time >= midnight.getTime()) return `Today ${clock}`;
  midnight.setDate(midnight.getDate() - 1);
  if (time >= midnight.getTime()) return `Yesterday ${clock}`;
  const year = d.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric';
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year })} ${clock}`;
}

export class ProgramHistory {
  items: HistoryItem[] = [];
  keep: number = KEEP_DEFAULT;
  private indexKey: string;

  constructor(
    private readonly store: Store,
    private readonly problemId: string,
  ) {
    this.indexKey = `${problemId}:history`;
  }

  private body = (id: string) => `${this.problemId}:history:${id}`;
  private original = (id: string) => `${this.body(id)}:original`;
  private forget = (id: string) => Promise.all([this.store.del(this.body(id)), this.store.del(this.original(id))]);

  static newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  /** Reads the index. The first time, the one program per language saved before there was a history goes into it. */
  async load(starters: [LangId, string][]): Promise<void> {
    const keep = await this.store.get<number>(SETTINGS.historyKeep);
    if ((KEEP_CHOICES as readonly number[]).includes(keep ?? 0)) this.keep = keep!;
    const index = await this.store.get<HistoryItem[]>(this.indexKey);
    if (index) {
      this.items = trim(index, Infinity).kept;
      return;
    }
    const k = keys(this.problemId);
    const [last, input, files] = await Promise.all([this.store.get<string>(k.lang), this.store.get<string>(k.input), this.store.get<KeptFile[]>(k.files)]);
    const old: HistoryItem[] = [];
    for (const [lang, starter] of starters) {
      const code = await this.store.get<string>(k.code(lang));
      if (code === undefined || code === starter) continue;
      const breakpoints = (await this.store.get<number[]>(k.breakpoints(lang))) ?? [];
      const id = `before-${lang}`; // the same in every tab that does this at once
      await this.store.set(this.body(id), { code, input: input ?? '', files: files ?? [], breakpoints } satisfies Program);
      const time = lang === last ? 100 : starters.length - old.length;
      old.push({ id, lang, time, used: time, preview: previewOf(code) });
    }
    this.items = trim(await this.store.update<HistoryItem[]>(this.indexKey, (now) => now ?? old), Infinity).kept;
  }

  /** Reads the index again: another tab may have changed it. */
  async refresh(): Promise<void> {
    this.items = trim((await this.store.get<HistoryItem[]>(this.indexKey)) ?? [], Infinity).kept;
  }

  read = (id: string): Promise<Program | undefined> => this.store.get<Program>(this.body(id));
  /** A shared program as it was shared. */
  readOriginal = (id: string): Promise<Program | undefined> => this.store.get<Program>(this.original(id));
  find = (id: string) => this.items.find((x) => x.id === id);

  /** The program last on screen in a language. */
  latest(lang: LangId): HistoryItem | undefined {
    return this.items.filter((x) => x.lang === lang).sort((a, b) => b.used - a.used)[0];
  }

  /** Stores a program, adding it to the list if it is not there (or was dropped by another tab). */
  async save(item: Omit<HistoryItem, 'preview' | 'used'>, program: Program): Promise<void> {
    const entry: HistoryItem = { ...item, used: Date.now(), preview: previewOf(program.code) };
    await this.store.set(this.body(item.id), program);
    await this.change((items) => [entry, ...items.filter((x) => x.id !== entry.id)], entry.id);
  }

  /** Stores a program exactly as it was shared, and that version of it to go back to. */
  async saveShared(item: Omit<HistoryItem, 'preview' | 'used'>, program: Program): Promise<void> {
    await this.store.set(this.original(item.id), program);
    await this.save(item, program);
  }

  /** Notes that a program is on screen, for `latest`. */
  touch(id: string): Promise<void> {
    return this.change((items) => items.map((x) => (x.id === id ? { ...x, used: Date.now() } : x)), id);
  }

  async remove(id: string): Promise<void> {
    await this.change((items) => items.filter((x) => x.id !== id));
    await this.forget(id);
  }

  async setKeep(n: number, spare?: string): Promise<void> {
    this.keep = n;
    await this.store.set(SETTINGS.historyKeep, n);
    await this.change((items) => items, spare);
  }

  private async change(fn: (items: HistoryItem[]) => HistoryItem[], spare?: string): Promise<void> {
    let dropped: HistoryItem[] = [];
    this.items = await this.store.update<HistoryItem[]>(this.indexKey, (now) => {
      const t = trim(fn(now ?? []), this.keep, spare);
      dropped = t.dropped;
      return t.kept;
    });
    await Promise.all(dropped.map((x) => this.forget(x.id)));
  }
}
