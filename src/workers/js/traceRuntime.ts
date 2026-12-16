/**
 * The functions an instrumented JavaScript program calls (see ide/trace/jsInstrument.ts), and the
 * recording they build: one snapshot of every frame's variables per statement.
 */
import type { Frame, HeapObject, TraceData, TraceStep, Value } from '../../ide/trace/format';
import { TraceStore } from '../../ide/trace/deltas';
import { TraceSink } from '../traceSink';

const MAX_ITEMS = 60;
const MAX_OBJECTS = 400;
const MAX_STR = 200;

const short = (s: string) => (s.length <= MAX_STR ? s : s.slice(0, MAX_STR - 1) + '…');

export class TraceLimit extends Error {
  constructor() {
    super('Trace limit reached');
  }
}

type Getter = () => Record<string, unknown>;

interface LiveFrame {
  func: string;
  get: Getter | null;
  /** The line of its last step. */
  line: number;
}

export class JsTracer {
  truncated = false;
  private stack: LiveFrame[] = [{ func: 'Global', get: null, line: 0 }];
  private readonly sink: TraceSink;
  /** What the sink sent, when no sink was given (tests). */
  private readonly store: TraceStore | null = null;
  private readonly breakpoints: Set<number> | null;
  /** Recording has begun (at once, or at the first breakpoint reached). */
  private started: boolean;
  /** The size budget is spent: the program runs on unrecorded. */
  private off = false;
  /** Object ids, kept for the whole run so the same object is the same box at every step. */
  private readonly ids = new Map<object, number>();

  constructor(
    private readonly max: number,
    private readonly outChars: () => number,
    opts: { sink?: TraceSink; breakpoints?: number[] } = {},
  ) {
    if (opts.sink) this.sink = opts.sink;
    else {
      const store = new TraceStore();
      this.store = store;
      this.sink = new TraceSink((m) => {
        if (m.type === 'trace-part') store.append(m.steps);
        else if (m.type === 'trace-end') store.finish(m);
      });
    }
    this.breakpoints = opts.breakpoints?.length ? new Set(opts.breakpoints) : null;
    this.started = !this.breakpoints;
  }

  /** The calls the program makes, as globals. */
  api() {
    return {
      __t: (line: number, get: Getter) => {
        const top = this.top();
        top.get = get;
        top.line = line;
        this.record(line, 'line');
      },
      /** Returning with no value; line 0 is the frame's last line (the end of the program). */
      __v: (line: number, get: Getter) => {
        const top = this.top();
        top.get = get;
        const at = line || top.line;
        if (at) this.record(at, 'return', this.stack.length === 1 ? 'end' : undefined);
      },
      __enter: (func: string) => {
        this.stack.push({ func, get: null, line: 0 });
      },
      __exit: () => {
        if (this.stack.length > 1) this.stack.pop();
      },
      __r: <T>(line: number, value: T): T => {
        this.record(line, 'return', `returns ${this.describe(value)}`);
        return value;
      },
    };
  }

  /** The last step, again, marked as where an uncaught exception ended the run. */
  exception(message: string): void {
    if (this.started && !this.truncated && !this.off) this.sink.exception(message, this.outChars());
  }

  /** The run is over: send the rest of the trace. */
  end(): void {
    this.sink.end(this.truncated);
  }

  /** The trace as recorded (only when no sink was given). */
  data(): TraceData {
    this.end();
    return this.store ? this.store.data() : { steps: [], truncated: this.truncated };
  }

  private top(): LiveFrame {
    return this.stack[this.stack.length - 1]!;
  }

  private describe(v: unknown): string {
    try {
      if (typeof v === 'string') return short(JSON.stringify(v));
      if (typeof v === 'function') return 'function';
      if (v && typeof v === 'object') return Array.isArray(v) ? `Array(${v.length})` : (Object.getPrototypeOf(v)?.constructor?.name ?? 'Object');
      return short(String(v));
    } catch {
      return '?';
    }
  }

  private record(line: number, event: TraceStep['event'], note?: string): void {
    if (this.off) return;
    if (!this.started) {
      if (!this.breakpoints!.has(line)) {
        this.sink.skipped++;
        return;
      }
      this.started = true;
    }
    if (this.sink.recorded >= this.max) {
      this.truncated = true;
      throw new TraceLimit();
    }
    const snap = new Snapshot(this.ids);
    const frames: Frame[] = this.stack.map((f) => ({ func: f.func, vars: f.get ? snap.vars(f.get) : [] }));
    const step: TraceStep = { line, event, frames, heap: snap.heap, out: this.outChars() };
    if (note) step.note = note;
    if (!this.sink.add(step)) this.off = true;
  }
}

class Snapshot {
  heap: Record<number, HeapObject> = {};
  private count = 0;

  constructor(private readonly ids: Map<object, number>) {}

  vars(get: Getter): [string, Value][] {
    let holder: Record<string, unknown>;
    try {
      holder = get();
    } catch {
      return [];
    }
    const out: [string, Value][] = [];
    for (const name of Object.keys(holder)) {
      let v: unknown;
      try {
        v = holder[name];
      } catch {
        continue; // not yet declared (temporal dead zone)
      }
      out.push([name, this.ref(v)]);
    }
    return out;
  }

  ref(v: unknown): Value {
    switch (typeof v) {
      case 'string':
        return { k: 'p', t: 'string', v: short(JSON.stringify(v)) };
      case 'number':
      case 'boolean':
      case 'undefined':
        return { k: 'p', t: typeof v, v: String(v) };
      case 'bigint':
        return { k: 'p', t: 'bigint', v: `${v}n` };
      case 'symbol':
        return { k: 'p', t: 'symbol', v: v.toString() };
      case 'function': {
        const name = (v as { name?: string }).name || '(anonymous)';
        return { k: 'p', t: 'function', v: /^class[\s{]/.test(Function.prototype.toString.call(v)) ? `class ${name}` : `function ${name}` };
      }
    }
    if (v === null) return { k: 'p', t: 'null', v: 'null' };
    const obj = v as object;
    let id = this.ids.get(obj);
    if (id !== undefined && this.heap[id]) return { k: 'r', id };
    if (this.count >= MAX_OBJECTS) return { k: 'p', t: 'object', v: '…' };
    this.count++;
    if (id === undefined) {
      id = this.ids.size + 1;
      this.ids.set(obj, id);
    }
    const proto = Object.getPrototypeOf(obj);
    const t = Array.isArray(obj) ? 'Array' : (proto?.constructor?.name ?? 'Object');
    const box: HeapObject = { t };
    this.heap[id] = box;
    try {
      if (Array.isArray(obj) || ArrayBuffer.isView(obj)) {
        const arr = obj as unknown as ArrayLike<unknown>;
        const n = Math.min(arr.length, MAX_ITEMS);
        box.items = [];
        for (let i = 0; i < n; i++) box.items.push(this.ref(arr[i]));
        if (arr.length > n) box.more = arr.length - n;
      } else if (obj instanceof Map) {
        const pairs = [...obj].slice(0, MAX_ITEMS);
        box.entries = pairs.map(([a, b]) => [this.ref(a), this.ref(b)]);
        if (obj.size > pairs.length) box.more = obj.size - pairs.length;
      } else if (obj instanceof Set) {
        const items = [...obj].slice(0, MAX_ITEMS);
        box.items = items.map((x) => this.ref(x));
        if (obj.size > items.length) box.more = obj.size - items.length;
      } else if (obj instanceof Date || obj instanceof RegExp || obj instanceof Error) {
        box.items = [{ k: 'p', t, v: short(obj instanceof Date ? obj.toISOString() : String(obj)) }];
      } else {
        const keys = Object.keys(obj);
        box.attrs = keys.slice(0, MAX_ITEMS).map((k) => [k, this.ref((obj as Record<string, unknown>)[k])]);
        if (keys.length > MAX_ITEMS) box.more = keys.length - MAX_ITEMS;
      }
    } catch {
      box.items = [{ k: 'p', t, v: '?' }];
    }
    return { k: 'r', id };
  }
}
