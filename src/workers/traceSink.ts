/**
 * Where every language's recorder hands its steps: they go to the page in parts as the program
 * runs (`trace-part`), so a run that is stopped, times out or crashes still leaves its trace behind.
 *
 * Recorders hand over full snapshots. A step is sent with only the heap objects whose contents
 * differ from what was last sent for that id, and every TRACE_KEYFRAME_EVERY steps with all of them
 * (`full`), which TraceStore (ide/trace/deltas.ts) rebuilds. Recording stops at TRACE_MAX_BYTES
 * sent, however many steps were allowed; `add` then returns false and the program runs on.
 */
import type { FromWorker } from '../ide/runner/protocol';
import { TRACE_KEYFRAME_EVERY, TRACE_MAX_BYTES, type HeapObject, type TraceStep } from '../ide/trace/format';

/** Steps are posted when this many are waiting, or this long after the last post. */
const POST_EVERY_STEPS = 200;
const POST_EVERY_MS = 100;

export class TraceSink {
  private sent = new Map<number, string>();
  private count = 0;
  private bytes = 0;
  private buffer: TraceStep[] = [];
  private lastPost = 0;
  private last: TraceStep | null = null;
  /** The size budget was reached: nothing more is recorded. */
  full = false;
  /** Steps run before the first breakpoint (set by the recorder). */
  skipped = 0;

  constructor(
    private readonly send: (m: FromWorker) => void,
    private readonly maxBytes = TRACE_MAX_BYTES,
    private readonly keyEvery = TRACE_KEYFRAME_EVERY,
  ) {
    this.lastPost = now();
  }

  /** Steps recorded so far. */
  get recorded(): number {
    return this.count;
  }

  /** Record a step (a full snapshot). False once the size budget is spent. */
  add(step: TraceStep): boolean {
    if (this.full) return false;
    const key = this.count % this.keyEvery === 0;
    if (key) this.sent.clear();
    const heap: Record<number, HeapObject> = {};
    let size = 64 + (step.note?.length ?? 0);
    for (const k of Object.keys(step.heap)) {
      const id = Number(k);
      const obj = step.heap[id]!;
      const text = JSON.stringify(obj);
      if (key || this.sent.get(id) !== text) {
        heap[id] = obj;
        this.sent.set(id, text);
        size += text.length;
      }
    }
    size += JSON.stringify(step.frames).length;
    if (this.bytes + size > this.maxBytes) {
      this.full = true;
      return false;
    }
    this.bytes += size;
    const wire: TraceStep = { line: step.line, event: step.event, frames: step.frames, heap, out: step.out };
    if (step.note !== undefined) wire.note = step.note;
    if (key) wire.full = true;
    this.buffer.push(wire);
    this.last = step;
    this.count++;
    if (this.buffer.length >= POST_EVERY_STEPS || now() - this.lastPost >= POST_EVERY_MS) this.flush();
    return true;
  }

  /** The last step again, marked as where an uncaught exception (or a crash) ended the run. */
  exception(note: string, out: number): void {
    if (this.last) this.add({ ...this.last, event: 'exception', note, out });
  }

  flush(): void {
    this.lastPost = now();
    if (!this.buffer.length) return;
    const steps = this.buffer;
    this.buffer = [];
    this.send({ type: 'trace-part', steps });
  }

  /** The run is over: post what is left and why recording stopped (if it did). */
  end(stepLimit: boolean): void {
    this.flush();
    this.send({
      type: 'trace-end',
      truncated: stepLimit || this.full,
      limit: this.full ? 'bytes' : stepLimit ? 'steps' : undefined,
      skipped: this.skipped,
    });
  }
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
