/**
 * What the page and every language worker say to each other. One shape for all languages, so
 * `RunnerHost` knows nothing about any of them.
 *
 * Input is never asked for: the whole Test Input travels with `run`, and each worker hands it to
 * the program a line at a time. Nothing ever blocks on the page, so no SharedArrayBuffer and no
 * cross-origin isolation headers are needed, and Stop is always `worker.terminate()`.
 */
import type { TraceData } from '../trace/format';

export type LangId = 'python' | 'javascript' | 'java' | 'cpp' | 'csharp' | 'vb';

/** A data file, as bytes. */
export interface RunFile {
  name: string;
  data: Uint8Array;
}

export interface Diagnostic {
  line: number;
  col?: number;
  endLine?: number;
  endCol?: number;
  severity: 'error' | 'warning';
  message: string;
}

export interface RunRequest {
  lang: LangId;
  code: string;
  /** The Test Input box, as typed. */
  input: string;
  files: RunFile[];
  /** Record a variable trace for replay after the run. */
  trace: boolean;
  /** Echo each line a line-reading call consumes into the output, as if typed. */
  echo: boolean;
}

export type ToWorker =
  | { type: 'init'; base: string }
  | ({ type: 'run'; id: number } & RunRequest)
  /** Python: clicks and keys in a tkinter window (a JSON array from TkRenderer.poll). */
  | { type: 'tk-events'; events: string };

export type FromWorker =
  /** The runtime is loaded and the next run will start at once. */
  | { type: 'ready' }
  | { type: 'status'; text: string }
  | { type: 'out'; s: string }
  | { type: 'err'; s: string }
  /** A line of input consumed by the program, shown as if typed. */
  | { type: 'echo'; s: string }
  /** A note from the IDE rather than the program (compile progress, warnings). */
  | { type: 'info'; s: string }
  | { type: 'diagnostics'; items: Diagnostic[] }
  /** Every file in the working folder after the run (sent even when the program failed). */
  | { type: 'files'; files: RunFile[]; skipped?: string[] }
  | { type: 'trace'; trace: TraceData }
  /** Python: a batch of tkinter drawing (a JSON array of operations for TkRenderer.flush). */
  | { type: 'tk'; ops: string }
  /** The run printed too much: the page terminates the worker. */
  | { type: 'limit' }
  | { type: 'done'; id: number; exitCode: number; error?: string }
  /** The runtime itself failed (could not load, or crashed beyond repair). */
  | { type: 'fatal'; error: string };

/** Output one run may produce before it is stopped. */
export const OUTPUT_MAX_CHARS = 400_000;
export const OUTPUT_MAX_LINES = 10_000;
/** Files handed back after a run: no more than this many, each no bigger. */
export const RESULT_MAX_FILES = 50;
export const RESULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
