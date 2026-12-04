/**
 * Mounting a run's data files into an Emscripten filesystem (Pyodide's, .NET's) and reading them
 * back afterwards. Everything lives under one working folder, never `/`: walking `/` sweeps the
 * runtime's own standard library into the student's files (pythoncoder learned that the hard way).
 */
import type { RunFile } from '../ide/runner/protocol';
import { RESULT_MAX_FILE_BYTES, RESULT_MAX_FILES } from '../ide/runner/protocol';

/** The parts of Emscripten's FS used here. */
export interface EmFS {
  mkdirTree(path: string): void;
  writeFile(path: string, data: Uint8Array): void;
  readFile(path: string): Uint8Array;
  readdir(path: string): string[];
  stat(path: string): { mode: number; size: number };
  isDir(mode: number): boolean;
  unlink(path: string): void;
  rmdir(path: string): void;
}

/** A relative path a data file may have: folders allowed, nothing escaping the working folder. */
export function safeRelPath(name: string): string | null {
  const parts = name.replace(/\\/g, '/').split('/').filter((p) => p && p !== '.');
  if (!parts.length || parts.some((p) => p === '..' || p.includes('\0'))) return null;
  return parts.join('/');
}

export function clearDir(fs: EmFS, dir: string): void {
  let names: string[];
  try {
    names = fs.readdir(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (n === '.' || n === '..') continue;
    const p = `${dir}/${n}`;
    if (fs.isDir(fs.stat(p).mode)) {
      clearDir(fs, p);
      fs.rmdir(p);
    } else fs.unlink(p);
  }
}

export function mountFiles(fs: EmFS, dir: string, files: RunFile[]): void {
  fs.mkdirTree(dir);
  clearDir(fs, dir);
  for (const f of files) {
    const rel = safeRelPath(f.name);
    if (!rel) continue;
    const slash = rel.lastIndexOf('/');
    if (slash > 0) fs.mkdirTree(`${dir}/${rel.slice(0, slash)}`);
    fs.writeFile(`${dir}/${rel}`, f.data);
  }
}

export function collectFiles(fs: EmFS, dir: string, skip: (rel: string) => boolean = () => false): { files: RunFile[]; skipped: string[] } {
  const files: RunFile[] = [];
  const skipped: string[] = [];
  const walk = (abs: string, rel: string) => {
    let names: string[];
    try {
      names = fs.readdir(abs);
    } catch {
      return;
    }
    for (const n of names.sort()) {
      if (n === '.' || n === '..') continue;
      const a = `${abs}/${n}`;
      const r = rel ? `${rel}/${n}` : n;
      if (skip(r)) continue;
      const st = fs.stat(a);
      if (fs.isDir(st.mode)) walk(a, r);
      else if (files.length >= RESULT_MAX_FILES || st.size > RESULT_MAX_FILE_BYTES) skipped.push(r);
      else files.push({ name: r, data: fs.readFile(a).slice() });
    }
  };
  walk(dir, '');
  return { files, skipped };
}
