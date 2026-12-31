/**
 * Helpers every language worker shares: posting, buffered output with a cap, and the Test Input
 * queue.
 */
import type { FromWorker, ToWorker } from '../ide/runner/protocol';
import { OUTPUT_MAX_CHARS, OUTPUT_MAX_LINES } from '../ide/runner/protocol';

export const post = (m: FromWorker, transfer?: Transferable[]): void =>
  (self as unknown as Worker).postMessage(m, transfer ?? []);

export function onMessages(handler: (m: ToWorker) => void | Promise<void>): void {
  (self as unknown as Worker).onmessage = (e: MessageEvent<ToWorker>) => {
    void handler(e.data);
  };
}

/** Thrown out of a write once a run has printed too much; the page terminates the worker. */
export class OutputLimitError extends Error {
  constructor() {
    super('Output limit reached');
  }
}

/**
 * Program output. A program runs synchronously, so a timer would never fire while it does: the
 * buffer flushes itself by size and by time on each write, and the worker calls `flush()` at the
 * end. `chars` counts everything written (out, err and echo), which is what a trace step's `out`
 * measures.
 */
export class Output {
  private kind: 'out' | 'err' | 'echo' | null = null;
  private buf = '';
  private last = Date.now();
  chars = 0;
  private lines = 0;
  capped = false;

  reset(): void {
    this.kind = null;
    this.buf = '';
    this.chars = 0;
    this.lines = 0;
    this.capped = false;
    this.last = Date.now();
  }

  write(kind: 'out' | 'err' | 'echo', s: string): void {
    if (this.capped || !s) return;
    let text = s;
    let stop = false;
    if (this.chars + text.length > OUTPUT_MAX_CHARS) {
      text = text.slice(0, OUTPUT_MAX_CHARS - this.chars);
      stop = true;
    }
    let nl = 0;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10 && ++nl + this.lines >= OUTPUT_MAX_LINES) {
        text = text.slice(0, i + 1);
        stop = true;
        break;
      }
    }
    this.lines += nl;
    this.chars += text.length;
    if (kind !== this.kind) this.flush();
    this.kind = kind;
    this.buf += text;
    const now = Date.now();
    if (this.buf.length > 16_384 || now - this.last > 40) this.flush();
    if (stop) {
      this.flush();
      this.capped = true;
      post({ type: 'info', s: `\n[Output limit reached: the program was stopped after ${OUTPUT_MAX_LINES.toLocaleString()} lines or ${OUTPUT_MAX_CHARS.toLocaleString()} characters]\n` });
      post({ type: 'limit' });
      throw new OutputLimitError();
    }
  }

  flush(): void {
    if (this.buf && this.kind) post({ type: this.kind, s: this.buf });
    this.buf = '';
    this.last = Date.now();
  }
}

/**
 * The Test Input, consumed as a line-reading program would: `line()` takes the next line (null at
 * the end), `rest()` takes everything left.
 */
export class InputQueue {
  private pos = 0;
  constructor(private readonly text: string) {
    // A Test Input box usually has no final newline; a program reading lines should still see
    // its last line as a complete one.
    if (text.length && !text.endsWith('\n')) this.text = text + '\n';
    this.text = this.text.replace(/\r\n?/g, '\n');
  }
  get done(): boolean {
    return this.pos >= this.text.length;
  }
  /** The next line without its newline, or null when there is none. */
  line(): string | null {
    if (this.done) return null;
    const end = this.text.indexOf('\n', this.pos);
    const stop = end < 0 ? this.text.length : end;
    const s = this.text.slice(this.pos, stop);
    this.pos = end < 0 ? stop : end + 1;
    return s;
  }
  rest(): string {
    const s = this.text.slice(this.pos);
    this.pos = this.text.length;
    return s;
  }
}

/**
 * The Test Input as the bytes a read of stdin returns: never past the end of a line in one read (as
 * a terminal), and nothing only at the very end. `onLine` hears each line as it is first read.
 */
export class StdinBytes {
  private pending = new Uint8Array(0);
  constructor(
    private readonly input: InputQueue,
    private readonly onLine?: (line: string) => void,
  ) {}
  read(max: number): Uint8Array {
    if (this.pending.length === 0) {
      const line = this.input.line();
      if (line === null) return new Uint8Array(0);
      this.onLine?.(line);
      this.pending = utf8.encode(line + '\n');
    }
    const chunk = this.pending.subarray(0, max);
    this.pending = this.pending.subarray(chunk.length);
    return chunk;
  }
}

export const utf8 = new TextEncoder();
export const fromUtf8 = (b: Uint8Array): string => new TextDecoder().decode(b);
