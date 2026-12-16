/**
 * Post-Run Trace Mode's pure parts: moving through a run as a debugger does (trace/debug.ts),
 * sending steps as deltas and rebuilding them (workers/traceSink.ts, trace/deltas.ts), saying why a
 * run ended (ending.ts) and laying out the diagram (trace/layout.ts).
 */
import { describe, expect, it } from 'vitest';
import { describeEnding } from '../src/ide/ending';
import type { FromWorker } from '../src/ide/runner/protocol';
import { arrives, firstBreakpoint, move, nextOnLine, type Steps } from '../src/ide/trace/debug';
import { TraceStore } from '../src/ide/trace/deltas';
import { clampTraceSteps, type HeapObject, type TraceStep, type Value } from '../src/ide/trace/format';
import { columns, crossings, place } from '../src/ide/trace/layout';
import { TraceSink } from '../src/workers/traceSink';

/** Steps from [line, depth, event?] (each frame named f0, f1…). */
function steps(spec: [number, number, TraceStep['event']?][]): Steps {
  const list = spec.map(([line, d, event = 'line']) => ({ line, event, frames: Array.from({ length: d }, (_, i) => ({ func: `f${i}`, vars: [] })) }));
  return { length: list.length, raw: (i) => list[i]! };
}

describe('moving through a run', () => {
  // main (depth 1) calls f (depth 2) on line 2, which calls g (depth 3) on line 11.
  const s = steps([
    [1, 1], //  0 main line 1
    [2, 1], //  1 main line 2: calls f
    [10, 2, 'call'], // 2
    [11, 2], // 3 f line 11: calls g
    [20, 3, 'call'], // 4
    [21, 3], // 5
    [21, 3, 'return'], // 6
    [12, 2], // 7
    [12, 2, 'return'], // 8
    [3, 1], // 9 main line 3
    [3, 1, 'return'], // 10
  ]);

  it('steps into, over and out by call depth', () => {
    expect(move(s, 1, 'into')).toBe(2);
    expect(move(s, 1, 'over')).toBe(9);
    expect(move(s, 3, 'over')).toBe(7);
    expect(move(s, 5, 'out')).toBe(7);
    expect(move(s, 3, 'out')).toBe(9);
    // Out of the outermost function: to the end.
    expect(move(s, 0, 'out')).toBe(10);
    expect(move(s, 10, 'into')).toBeNull();
    expect(move(s, 10, 'over')).toBeNull();
  });

  it('steps backwards the same way', () => {
    expect(move(s, 9, 'back-over')).toBe(1);
    expect(move(s, 7, 'back-over')).toBe(3);
    expect(move(s, 5, 'back-out')).toBe(3);
    expect(move(s, 9, 'back-into')).toBe(8);
    expect(move(s, 0, 'back-into')).toBeNull();
    expect(move(s, 4, 'start')).toBe(0);
    expect(move(s, 0, 'start')).toBeNull();
    expect(move(s, 4, 'end')).toBe(10);
  });

  it('continues to the next arrival at a breakpoint, not the same line again', () => {
    const bps = new Set([21]);
    expect(firstBreakpoint(s, bps)).toBe(5);
    expect(arrives(s, 5, bps)).toBe(true);
    expect(arrives(s, 6, bps)).toBe(false); // the return step on the same line
    expect(move(s, 0, 'continue', bps)).toBe(5);
    expect(move(s, 5, 'continue', bps)).toBe(10); // none left: to the end
    expect(move(s, 9, 'back-continue', bps)).toBe(5);
    expect(firstBreakpoint(s, new Set([99]))).toBeNull();
  });

  it('counts a recursive call arriving at the same line as a new arrival', () => {
    const r = steps([
      [5, 2], // 0 f line 5
      [5, 3, 'call'], // 1 f again, line 5
      [5, 3], // 2
      [6, 2], // 3
    ]);
    expect(arrives(r, 1, new Set([5]))).toBe(true);
    expect(arrives(r, 2, new Set([5]))).toBe(false);
    expect(nextOnLine(r, 0, 6)).toBe(3);
  });
});

describe('trace deltas', () => {
  const obj = (n: number): HeapObject => ({ t: 'list', items: [{ k: 'p', t: 'int', v: String(n) }] });
  const step = (i: number): TraceStep => ({
    line: i + 1,
    event: 'line',
    frames: [{ func: 'main', vars: [['a', { k: 'r', id: 1 }], ['b', { k: 'r', id: 2 }]] }],
    // Object 1 changes every step, object 2 every third step.
    heap: { 1: obj(i), 2: obj(Math.floor(i / 3)) },
    out: i,
  });

  it('sends only what changed and rebuilds every step whole', () => {
    const parts: FromWorker[] = [];
    const sink = new TraceSink((m) => parts.push(m), 1 << 30, 4);
    const all = Array.from({ length: 11 }, (_, i) => step(i));
    for (const st of all) expect(sink.add(st)).toBe(true);
    sink.skipped = 7;
    sink.end(true);
    const store = new TraceStore();
    for (const m of parts) {
      if (m.type === 'trace-part') store.append(m.steps);
      if (m.type === 'trace-end') store.finish(m);
    }
    expect(store.length).toBe(11);
    expect(store.truncated).toBe(true);
    expect(store.limit).toBe('steps');
    expect(store.skipped).toBe(7);
    // Keyframes every 4 steps; in between only changed objects travel.
    expect(store.raw(0).full).toBe(true);
    expect(store.raw(4).full).toBe(true);
    expect(Object.keys(store.raw(1).heap)).toEqual(['1']);
    expect(Object.keys(store.raw(3).heap).sort()).toEqual(['1', '2']);
    // Forwards, backwards and jumping all give the whole step.
    for (const i of [0, 1, 2, 3, 9, 5, 10, 2, 6]) expect(store.step(i).heap).toEqual(all[i]!.heap);
    expect(store.data().steps.map((st) => st.heap)).toEqual(all.map((st) => st.heap));
  });

  it('stops at the size budget and says so', () => {
    const parts: FromWorker[] = [];
    const sink = new TraceSink((m) => parts.push(m), 900, 200);
    let added = 0;
    for (let i = 0; i < 50 && sink.add(step(i)); i++) added++;
    expect(added).toBeGreaterThan(0);
    expect(added).toBeLessThan(50);
    expect(sink.add(step(99))).toBe(false);
    sink.end(false);
    const end = parts.at(-1)!;
    expect(end).toMatchObject({ type: 'trace-end', truncated: true, limit: 'bytes' });
  });

  it('clamps the step setting', () => {
    expect(clampTraceSteps(20_000)).toBe(20_000);
    expect(clampTraceSteps(10)).toBe(1_000);
    expect(clampTraceSteps(1e9)).toBe(50_000);
    expect(clampTraceSteps('x')).toBe(5_000);
  });
});

describe('why a run ended', () => {
  it('says what happened rather than an exit code', () => {
    expect(describeEnding({ exitCode: 0, reason: { kind: 'ok' } }, '12 ms')).toEqual({ text: 'Finished in 12 ms', full: 'Finished in 12 ms', ok: true, error: false });
    const long = 'x'.repeat(120);
    const e = describeEnding({ exitCode: 1, reason: { kind: 'exception', name: 'ValueError', message: long, line: 2 } }, '1 s');
    expect(e.text.length).toBeLessThan(e.full.length);
    expect(e.full).toContain(long);
    expect(e.error).toBe(true);
    expect(describeEnding({ exitCode: 0, ended: 'stopped' }, '1 s').error).toBe(false);
    expect(describeEnding({ exitCode: 1, reason: { kind: 'exception', name: 'ZeroDivisionError', message: 'division by zero', line: 5 } }, '0.4 s').text).toBe('Error on line 5: ZeroDivisionError (division by zero) · 0.4 s');
    expect(describeEnding({ exitCode: 1, reason: { kind: 'compile', errors: 2, line: 3 } }, '1 s').text).toBe('Did not compile: 2 errors (the first on line 3)');
    expect(describeEnding({ exitCode: 3, reason: { kind: 'exit', code: 3 } }, '1 s').text).toContain('exit code 3');
    expect(describeEnding({ exitCode: 1, reason: { kind: 'trace-limit', steps: 20000 } }, '1 s').text).toContain('20,000 steps');
    expect(describeEnding({ exitCode: 1, ended: 'stopped' }, '2 s').text).toBe('Stopped: you pressed Stop after 2 s');
    expect(describeEnding({ exitCode: 1, ended: 'timeout' }, '10 s', 10_000).text).toContain('10 s time limit');
    expect(describeEnding({ exitCode: 1, ended: 'crashed', error: 'out of memory' }, '1 s').text).toBe('The runtime failed: out of memory');
  });
});

describe('diagram layout', () => {
  const r = (id: number): Value => ({ k: 'r', id });
  const node = (...refs: number[]): HeapObject => ({ t: 'Node', attrs: refs.map((id, i): [string, Value] => [`n${i}`, r(id)]) });

  it('puts objects in columns by distance and orders them to cut crossings', () => {
    // Variables a, b point at 1, 2; 1 points at 4, 2 at 3: written the other way round, they cross.
    const step = {
      frames: [{ func: 'main', vars: [['a', r(1)], ['b', r(2)]] as [string, Value][] }],
      heap: { 1: node(4), 2: node(3), 3: node(), 4: node(), 9: node() },
    };
    const { cols, from } = columns(step);
    expect(cols).toEqual([[1, 2], [4, 3]]);
    expect(crossings(cols, from)).toBe(0);
    expect(crossings([[1, 2], [3, 4]], from)).toBe(1);
    // Object 9 is unreachable and not shown.
    expect(cols.flat()).not.toContain(9);
  });

  it('puts what a variable points at first, and survives a cycle', () => {
    // a → b → c → a (a cycle), with variables on a and c.
    const step = {
      frames: [{ func: 'main', vars: [['a', r(1)], ['c', r(3)]] as [string, Value][] }],
      heap: { 1: node(2), 2: node(3), 3: node(1) },
    };
    const { cols } = columns(step);
    expect(cols.map((c) => [...c].sort())).toEqual([[1, 3], [2]]);
  });

  it('stacks boxes in columns and steps around pinned ones', () => {
    const size = () => ({ w: 50, h: 20 });
    const free = place([[1, 2], [3]], size, new Map(), 30, 10);
    expect(free.get(1)).toEqual({ x: 0, y: 0, w: 50, h: 20 });
    expect(free.get(2)).toEqual({ x: 0, y: 30, w: 50, h: 20 });
    expect(free.get(3)).toEqual({ x: 80, y: 0, w: 50, h: 20 });
    const pinned = place([[1, 2], [3]], size, new Map([[3, { x: 0, y: 5 }]]), 30, 10);
    expect(pinned.get(3)).toMatchObject({ x: 0, y: 5 });
    // 1 would overlap the pinned box, so it moves below it, and 2 below that.
    expect(pinned.get(1)!.y).toBeGreaterThanOrEqual(25);
    expect(pinned.get(2)!.y).toBeGreaterThan(pinned.get(1)!.y);
  });
});
