/**
 * Moving through a recorded run as a debugger would: step into / over / out, continue to the next
 * breakpoint, and each of those backwards. Worked out from the steps alone: a step's call depth is
 * its number of frames, which every language's recorder keeps the same way (a Global / Globals /
 * Statics frame, when there is one, is always there and only adds the same amount to every step).
 */
import type { TraceStep } from './format';

/** What navigation needs of a trace: the steps' lines, events and frames (not their heaps). */
export interface Steps {
  readonly length: number;
  raw(i: number): Pick<TraceStep, 'line' | 'event' | 'frames'>;
}

export type Move = 'into' | 'over' | 'out' | 'continue' | 'back-into' | 'back-over' | 'back-out' | 'back-continue' | 'start' | 'end';

const depth = (s: Steps, i: number) => s.raw(i).frames.length;

/**
 * A step that arrives at a breakpoint: on a breakpoint line, and not merely the same line again
 * (a return step after its line, or a loop on one line counted once per arrival).
 */
export function arrives(s: Steps, j: number, breakpoints: ReadonlySet<number>): boolean {
  const st = s.raw(j);
  if (!breakpoints.has(st.line)) return false;
  if (j === 0) return true;
  const prev = s.raw(j - 1);
  return prev.line !== st.line || prev.frames.length !== st.frames.length;
}

/** The first step arriving at a breakpoint, or null. */
export function firstBreakpoint(s: Steps, breakpoints: ReadonlySet<number>): number | null {
  for (let j = 0; j < s.length; j++) if (arrives(s, j, breakpoints)) return j;
  return null;
}

/** Where a move from step i lands, or null when it cannot move. */
export function move(s: Steps, i: number, how: Move, breakpoints: ReadonlySet<number> = new Set()): number | null {
  const n = s.length;
  if (!n) return null;
  const last = n - 1;
  const d = i >= 0 && i < n ? depth(s, i) : 0;
  const found = (j: number) => (j === i ? null : j);
  switch (how) {
    case 'start':
      return found(0);
    case 'end':
      return found(last);
    case 'into':
      return i < last ? i + 1 : null;
    case 'back-into':
      return i > 0 ? i - 1 : null;
    case 'over':
      for (let j = i + 1; j < n; j++) if (depth(s, j) <= d) return j;
      return found(last);
    case 'out':
      for (let j = i + 1; j < n; j++) if (depth(s, j) < d) return j;
      return found(last);
    case 'back-over':
      for (let j = i - 1; j >= 0; j--) if (depth(s, j) <= d) return j;
      return found(0);
    case 'back-out':
      for (let j = i - 1; j >= 0; j--) if (depth(s, j) < d) return j;
      return found(0);
    case 'continue':
      for (let j = i + 1; j < n; j++) if (arrives(s, j, breakpoints)) return j;
      return found(last);
    case 'back-continue':
      for (let j = i - 1; j >= 0; j--) if (arrives(s, j, breakpoints)) return j;
      return found(0);
  }
}

/** The next step on a line (run to cursor), or null. */
export function nextOnLine(s: Steps, i: number, line: number): number | null {
  for (let j = i + 1; j < s.length; j++) if (s.raw(j).line === line) return j;
  return null;
}
