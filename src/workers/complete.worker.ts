/**
 * Autocomplete for Python: Jedi in a Pyodide of its own (ported from miniboard, which ported it from
 * pythoncoder).
 *
 * Never a run's worker: a run can hold that one for as long as it likes, and suggestions must keep
 * coming while it does. Jedi and parso are Pyodide's own wheels, committed in vendor/pyodide/ and
 * copied beside Pyodide by scripts/copy-runtimes.mjs. Jedi only reads the text; nothing typed in
 * the editor is ever run here.
 *
 * Requests are answered one at a time, newest first: one overtaken while it waits gets nothing,
 * so fast typing never builds a backlog. The page's side is src/ide/complete/jedi.ts.
 */
import type { PyodideAPI } from 'pyodide';
import helperSource from './python/complete.py?raw';
import type { CompleteRequest, FromCompleteWorker, ToCompleteWorker } from '../ide/complete/wire';

const ROOT = '/work';

interface Helper {
  complete(code: string, line: number, column: number): string;
  describe(code: string, line: number, column: number, name: string): string;
}

const post = (m: FromCompleteWorker) => (self as unknown as Worker).postMessage(m);

let pyodide: PyodideAPI | null = null;
let helper: Helper | null = null;
let ready: Promise<void> | null = null;
let pending: CompleteRequest | null = null;
let busy = false;
/** Paths written for the data files, so one that has gone can be removed. */
let written = new Set<string>();
let files: Record<string, string> = {};

async function load(base: string): Promise<void> {
  // No JSPI: nothing here needs it, and terminating a worker inside a JSPI call can take the whole
  // tab down in Chromium.
  const wasm = WebAssembly as unknown as Record<string, unknown>;
  for (const name of ['Suspending', 'Suspender', 'promising']) Reflect.deleteProperty(wasm, name);
  const indexURL = `${base}runtimes/pyodide/`;
  const { loadPyodide } = (await import(/* @vite-ignore */ `${indexURL}pyodide.mjs`)) as typeof import('pyodide');
  const py = await loadPyodide({ indexURL, packages: [] });
  await py.loadPackage(['jedi'], { messageCallback: () => {}, errorCallback: () => {} });
  py.FS.mkdirTree(ROOT);
  py.FS.mkdirTree('/helper');
  py.FS.writeFile('/helper/mc_complete.py', helperSource);
  py.runPython('import sys\nsys.dont_write_bytecode = True\nif "/helper" not in sys.path: sys.path.insert(0, "/helper")');
  helper = py.pyimport('mc_complete') as unknown as Helper;
  pyodide = py;
  writeFiles();
  // Jedi's first answer reads the builtins' stubs (a second or two): pay for it now, not on the first dot.
  helper.complete('[].a\nimport math\nmath.s', 1, 4);
  helper.complete('import math\nmath.s', 2, 6);
}

/** Put the data files that are modules in /work beside main.py, and take away the ones that went. */
function writeFiles(): void {
  if (!pyodide) return;
  const FS = pyodide.FS;
  const next = new Set<string>();
  for (const [name, text] of Object.entries(files)) {
    const rel = name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel || rel === 'main.py' || rel.split('/').some((p) => p === '' || p === '.' || p === '..')) continue;
    const path = `${ROOT}/${rel}`;
    try {
      FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
      FS.writeFile(path, text);
      next.add(path);
    } catch {
      // One file that cannot be written costs only its own suggestions.
    }
  }
  for (const path of written) {
    if (next.has(path)) continue;
    try {
      FS.unlink(path);
    } catch {
      // Already gone.
    }
  }
  written = next;
}

function answer(r: CompleteRequest): void {
  let json = 'null';
  try {
    json = r.kind === 'complete' ? helper!.complete(r.code, r.line, r.column) : helper!.describe(r.code, r.line, r.column, r.name ?? '');
  } catch {
    json = 'null';
  }
  let result: unknown = null;
  try {
    result = JSON.parse(json);
  } catch {
    result = null;
  }
  post({ type: 'result', id: r.id, result });
}

async function drain(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    await ready;
    while (pending) {
      const r = pending;
      pending = null;
      answer(r);
      // Let newer requests arrive (and overtake the queue) between answers.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } catch {
    if (pending) post({ type: 'result', id: pending.id, result: null });
    pending = null;
  } finally {
    busy = false;
  }
}

(self as unknown as Worker).onmessage = (e: MessageEvent<ToCompleteWorker>) => {
  const m = e.data;
  if (!m || typeof m !== 'object') return;
  if (m.type === 'init') {
    ready ??= load(m.base).then(
      () => post({ type: 'ready' }),
      (err: unknown) => {
        post({ type: 'error', message: String(err instanceof Error ? err.message : err).slice(0, 500) });
        throw err;
      },
    );
    ready.catch(() => {});
    return;
  }
  if (m.type === 'files') {
    files = m.files ?? {};
    writeFiles();
    return;
  }
  if (m.type === 'request') {
    // Overtaken: the older request gets nothing.
    if (pending) post({ type: 'result', id: pending.id, result: null });
    pending = m.request;
    if (ready) void drain();
    else {
      post({ type: 'result', id: pending.id, result: null });
      pending = null;
    }
  }
};
