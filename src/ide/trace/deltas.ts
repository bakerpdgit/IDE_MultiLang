/**
 * The page's copy of a recorded run, as it arrives in parts from the worker. Each step on the wire
 * carries only the heap objects that changed since they were last sent (see workers/traceSink.ts),
 * so `step(i)` rebuilds the whole heap from the last full step at or before i, keeping the step it
 * last rebuilt so that stepping forward costs one merge.
 */
import type { HeapObject, TraceData, TraceStep } from './format';

export class TraceStore {
  private wire: TraceStep[] = [];
  private cache: { i: number; heap: Record<number, HeapObject> } | null = null;
  truncated = false;
  limit: TraceData['limit'];
  skipped = 0;

  static from(data: TraceData): TraceStore {
    const s = new TraceStore();
    s.append(data.steps);
    s.finish(data);
    return s;
  }

  append(steps: TraceStep[]): void {
    for (const st of steps) this.wire.push(st);
  }

  finish(end: { truncated: boolean; limit?: TraceData['limit']; skipped?: number }): void {
    this.truncated = end.truncated;
    this.limit = end.limit;
    this.skipped = end.skipped ?? 0;
  }

  get length(): number {
    return this.wire.length;
  }

  /** The step as sent: line, event and frames are whole; the heap may be partial. */
  raw(i: number): TraceStep {
    return this.wire[i]!;
  }

  /** The step with every object it can reach. */
  step(i: number): TraceStep {
    const st = this.wire[i]!;
    let from: number;
    let heap: Record<number, HeapObject>;
    if (this.cache && this.cache.i <= i && !this.fullBetween(this.cache.i + 1, i)) {
      from = this.cache.i + 1;
      heap = this.cache.heap;
    } else {
      let k = i;
      while (k > 0 && !this.wire[k]!.full) k--;
      from = k;
      heap = {};
    }
    for (let j = from; j <= i; j++) {
      const w = this.wire[j]!;
      if (w.full) heap = { ...w.heap };
      else Object.assign(heap, w.heap);
    }
    this.cache = { i, heap };
    return { ...st, heap: { ...heap } };
  }

  private fullBetween(a: number, b: number): boolean {
    for (let j = a; j <= b; j++) if (this.wire[j]!.full) return true;
    return false;
  }

  /** Everything, with every step whole (for tests and for exporting). */
  data(): TraceData {
    return { steps: this.wire.map((_, i) => this.step(i)), truncated: this.truncated, limit: this.limit, skipped: this.skipped };
  }
}
