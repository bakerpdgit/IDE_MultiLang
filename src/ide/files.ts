/**
 * The data files: what a run is given, and what it gave back.
 *
 * Every run is handed the current set; afterwards the files the run left behind replace it, so
 * a file written by one run is there for the next, and each is marked by what that run did to it.
 * A file the program deleted stays listed (struck through) until the next run.
 *
 * Files live for the session unless the student turns on "keep", which saves them in the browser
 * (the IDE does that through `onKeptChange`).
 */
import type { RunFile } from './runner/protocol';

export type Badge = 'new' | 'changed' | 'deleted' | null;

export interface DataFile {
  name: string;
  data: Uint8Array;
  keep: boolean;
  badge: Badge;
}

export interface KeptFile {
  name: string;
  data: Uint8Array;
}

export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export function validFileName(name: string): string | null {
  const n = name.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!n) return 'A file needs a name.';
  if (n.length > 120) return 'That name is too long.';
  if (n.split('/').some((p) => p === '' || p === '.' || p === '..')) return 'That is not a usable file name.';
  if (/[<>:"|?*\u0000-\u001f]/.test(n)) return 'File names cannot contain < > : " | ? * or control characters.';
  return null;
}

/** Whether bytes read as text (UTF-8, no NULs), so the file can be edited in place. */
export function isText(data: Uint8Array): boolean {
  const head = data.subarray(0, 8192);
  if (head.includes(0)) return false;
  try {
    // A character cut off at the end of the sample is not an error: stream mode allows it.
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: head.length < data.length });
    return true;
  } catch {
    return false;
  }
}

export class FileSet {
  files: DataFile[] = [];
  onChange: () => void = () => {};
  onKeptChange: (kept: KeptFile[]) => void = () => {};

  get(name: string): DataFile | undefined {
    return this.files.find((f) => f.name === name);
  }

  /** Add or replace a file (from New, Upload or an edit). */
  put(name: string, data: Uint8Array, keep?: boolean): void {
    const old = this.get(name);
    if (old) {
      old.data = data;
      if (old.badge === 'deleted') old.badge = null;
      if (keep !== undefined) old.keep = keep;
    } else {
      this.files.push({ name, data, keep: keep ?? false, badge: null });
      this.sort();
    }
    this.changed(old?.keep || keep);
  }

  remove(names: string[]): void {
    const set = new Set(names);
    const keptTouched = this.files.some((f) => set.has(f.name) && f.keep);
    this.files = this.files.filter((f) => !set.has(f.name));
    this.changed(keptTouched);
  }

  rename(from: string, to: string): void {
    const f = this.get(from);
    if (!f || from === to) return;
    this.files = this.files.filter((x) => x.name !== to);
    f.name = to;
    this.sort();
    this.changed(f.keep);
  }

  setKeep(name: string, keep: boolean): void {
    const f = this.get(name);
    if (!f) return;
    f.keep = keep;
    this.changed(true);
  }

  /** What a run is given. */
  forRun(): RunFile[] {
    return this.files.filter((f) => f.badge !== 'deleted').map((f) => ({ name: f.name, data: f.data }));
  }

  /** Take in what a run left behind, marking what it did. */
  applyRun(after: RunFile[]): void {
    const before = new Map(this.files.filter((f) => f.badge !== 'deleted').map((f) => [f.name, f]));
    const next: DataFile[] = [];
    let keptTouched = false;
    for (const a of after) {
      const old = before.get(a.name);
      before.delete(a.name);
      if (!old) next.push({ name: a.name, data: a.data, keep: false, badge: 'new' });
      else {
        const same = sameBytes(old.data, a.data);
        if (!same && old.keep) keptTouched = true;
        next.push({ name: a.name, data: a.data, keep: old.keep, badge: same ? null : 'changed' });
      }
    }
    for (const gone of before.values()) {
      if (gone.keep) keptTouched = true;
      next.push({ ...gone, keep: false, badge: 'deleted' });
    }
    this.files = next;
    this.sort();
    this.changed(keptTouched);
  }

  /** Restore the kept files at start-up. */
  load(kept: KeptFile[]): void {
    this.files = kept.map((k) => ({ name: k.name, data: k.data, keep: true, badge: null }));
    this.sort();
    this.onChange();
  }

  /** Another program's files, in place of these. */
  replace(files: DataFile[]): void {
    this.files = files;
    this.onChange();
  }

  kept(): KeptFile[] {
    return this.files.filter((f) => f.keep && f.badge !== 'deleted').map((f) => ({ name: f.name, data: f.data }));
  }

  private sort() {
    this.files.sort((a, b) => a.name.localeCompare(b.name));
  }

  private changed(keptTouched: boolean | undefined) {
    this.onChange();
    if (keptTouched) this.onKeptChange(this.kept());
  }
}
