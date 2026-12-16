/**
 * A recorded run, for replay after it finishes: one snapshot per executed line, Python Tutor
 * style. Values are either primitives or references into a heap of objects, so two names bound to
 * the same list point at the same box, and a list that contains itself is not a problem.
 *
 * Recorders produce full snapshots. On the way to the page (workers/traceSink.ts) each step keeps
 * only the heap objects whose contents changed since they were last sent, with a full step (`full`)
 * every TRACE_KEYFRAME_EVERY steps; TraceStore (trace/deltas.ts) rebuilds any step from those.
 * Object ids last for the whole run, so the same list is the same box at every step.
 */

/** Steps recorded when nothing else is asked for. */
export const TRACE_DEFAULT_STEPS = 5_000;
/** The range the step setting may take. */
export const TRACE_MIN_STEPS = 1_000;
export const TRACE_MAX_STEPS = 50_000;
/** However many steps are allowed, recording stops once this much has been sent. */
export const TRACE_MAX_BYTES = 64 * 1024 * 1024;
/** A step carrying the whole heap this often, so any step is rebuilt from a few before it. */
export const TRACE_KEYFRAME_EVERY = 200;

export function clampTraceSteps(n: unknown): number {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v) || v <= 0) return TRACE_DEFAULT_STEPS;
  return Math.max(TRACE_MIN_STEPS, Math.min(TRACE_MAX_STEPS, v));
}

export type Value =
  /** t: the type's name; v: how it is shown. */
  | { k: 'p'; t: string; v: string }
  | { k: 'r'; id: number };

export interface HeapObject {
  /** The type's name as the language shows it (list, dict, Point, Array, Map...). */
  t: string;
  /** list / tuple / set / array: items in order. */
  items?: Value[];
  /** dict / map / object fields. */
  entries?: [Value, Value][];
  attrs?: [string, Value][];
  /** More than was recorded. */
  more?: number;
}

export interface Frame {
  /** The function's name, or a label such as "Global" / "main" / "Statics". */
  func: string;
  vars: [string, Value][];
}

/** The names of frames that hold a program's globals or static fields rather than a call. */
export const GLOBAL_FRAMES = new Set(['Global', 'Globals', 'Statics']);

export interface TraceStep {
  /** 1-based line in the student's file about to run (or returning / raising). */
  line: number;
  event: 'line' | 'call' | 'return' | 'exception';
  /** Outermost first. */
  frames: Frame[];
  /** On the wire: the objects changed since last sent (all of them when `full`). From TraceStore: every object. */
  heap: Record<number, HeapObject>;
  /** How much of the run's output (in characters) had been written by this step. */
  out: number;
  /** A return value or exception message for 'return' / 'exception' steps. */
  note?: string;
  /** The heap is complete: nothing is carried over from earlier steps. */
  full?: true;
}

export interface TraceData {
  steps: TraceStep[];
  /** The program ran on past the last recorded step. */
  truncated: boolean;
  /** Why recording ended early: the step limit (which stops the program) or the size budget. */
  limit?: 'steps' | 'bytes';
  /** Steps run before the first breakpoint was reached, and so not recorded. */
  skipped?: number;
}
