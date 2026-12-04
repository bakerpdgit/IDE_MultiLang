/**
 * A recorded run, for replay after it finishes: one snapshot per executed line, Python Tutor
 * style. Values are either primitives or references into a heap of objects, so two names bound to
 * the same list point at the same box, and a list that contains itself is not a problem.
 *
 * Every step is a full snapshot (frames and the heap objects they reach), capped by
 * TRACE_MAX_STEPS. That is simple to replay — any step is shown on its own — and a few thousand
 * steps of a student's program is a few megabytes at most.
 */

export const TRACE_MAX_STEPS = 5_000;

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
  /** The function's name, or a label such as "Global" / "main". */
  func: string;
  vars: [string, Value][];
}

export interface TraceStep {
  /** 1-based line in the student's file about to run (or returning / raising). */
  line: number;
  event: 'line' | 'call' | 'return' | 'exception';
  /** Outermost first. */
  frames: Frame[];
  heap: Record<number, HeapObject>;
  /** How much of the run's output (in characters) had been written by this step. */
  out: number;
  /** A return value or exception message for 'return' / 'exception' steps. */
  note?: string;
}

export interface TraceData {
  steps: TraceStep[];
  /** The program ran on past the last recorded step. */
  truncated: boolean;
}
