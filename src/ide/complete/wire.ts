/** What the page and the Python completion worker (src/workers/complete.worker.ts) say to each other. */

export type CompleteRequest = {
  id: number;
  kind: 'complete' | 'describe';
  /** The program's whole text as the editor holds it. */
  code: string;
  /** 1-based line, 0-based column (Jedi's). */
  line: number;
  column: number;
  /** `describe`: which completion. */
  name?: string;
};

export type ToCompleteWorker =
  | { type: 'init'; base: string }
  /** The data files that are Python modules, name → text: replaces the last set. */
  | { type: 'files'; files: Record<string, string> }
  | { type: 'request'; request: CompleteRequest };

/** One suggestion: a name and Jedi's kind of it (module, class, function, instance, keyword...). */
export interface JediItem {
  name: string;
  kind: string;
}

/** A suggestion's signature (or description) and the first paragraph of its docstring. */
export interface JediInfo {
  detail: string;
  doc: string;
}

export type FromCompleteWorker =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | { type: 'result'; id: number; result: unknown };
