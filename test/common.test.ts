import { beforeEach, describe, expect, it } from 'vitest';
import type { FromWorker } from '../src/ide/runner/protocol';
import { OUTPUT_MAX_LINES } from '../src/ide/runner/protocol';

const posted: FromWorker[] = [];
(globalThis as unknown as { self: unknown }).self = { postMessage: (m: FromWorker) => posted.push(m) };
const { InputQueue, Output, OutputLimitError, StdinBytes } = await import('../src/workers/common');

describe('InputQueue', () => {
  it('gives lines, treats a missing final newline as present and CRLF as LF', () => {
    const q = new InputQueue('a\r\nb');
    expect(q.line()).toBe('a');
    expect(q.line()).toBe('b');
    expect(q.line()).toBeNull();
    expect(q.done).toBe(true);
  });

  it('an empty input has no lines at all', () => {
    expect(new InputQueue('').line()).toBeNull();
  });
});

describe('StdinBytes', () => {
  it('gives a long line in full, in reads of any size, and nothing only at the end', () => {
    const text = 'é'.repeat(50_000) + '\n\nlast\n';
    const lines: string[] = [];
    const stdin = new StdinBytes(new InputQueue(text), (l) => lines.push(l));
    const got: number[] = [];
    for (let b = stdin.read(8192); b.length; b = stdin.read(8192)) got.push(...b);
    expect(new TextDecoder().decode(new Uint8Array(got))).toBe(text);
    expect(lines.slice(1)).toEqual(['', 'last']);
    expect(stdin.read(10).length).toBe(0);
  });
});

describe('Output', () => {
  beforeEach(() => posted.splice(0));

  it('keeps out, err and echo apart and in order', () => {
    const out = new Output();
    out.write('out', 'a');
    out.write('err', 'b');
    out.write('out', 'c');
    out.flush();
    expect(posted).toEqual([{ type: 'out', s: 'a' }, { type: 'err', s: 'b' }, { type: 'out', s: 'c' }]);
  });

  it('stops a program that prints too many lines, keeping what fitted', () => {
    const out = new Output();
    expect(() => {
      for (let i = 0; ; i++) out.write('out', `${i}\n`);
    }).toThrow(OutputLimitError);
    const text = posted.filter((m) => m.type === 'out').map((m) => (m as { s: string }).s).join('');
    expect(text.split('\n').length - 1).toBe(OUTPUT_MAX_LINES);
    expect(posted.some((m) => m.type === 'limit')).toBe(true);
    // Once capped, further writes are ignored rather than thrown again.
    expect(() => out.write('out', 'more')).not.toThrow();
  });
});
