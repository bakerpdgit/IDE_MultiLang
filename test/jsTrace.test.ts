import { describe, expect, it } from 'vitest';
import { instrumentJs } from '../src/ide/trace/jsInstrument';
import { JsTracer } from '../src/workers/js/traceRuntime';
import type { Value } from '../src/ide/trace/format';

/** Instruments `code`, runs it, and returns the trace. */
function trace(code: string, breakpoints: number[] = []) {
  const tracer = new JsTracer(5000, () => 0, { breakpoints });
  const api = tracer.api();
  const src = instrumentJs(code);
  new Function('__t', '__enter', '__exit', '__r', '__v', src)(api.__t, api.__enter, api.__exit, api.__r, api.__v);
  return tracer.data().steps;
}

function traceData(code: string, breakpoints: number[] = []) {
  const tracer = new JsTracer(5000, () => 0, { breakpoints });
  const api = tracer.api();
  new Function('__t', '__enter', '__exit', '__r', '__v', instrumentJs(code))(api.__t, api.__enter, api.__exit, api.__r, api.__v);
  return tracer.data();
}

const prim = (v: Value | undefined) => (v && v.k === 'p' ? v.v : undefined);
const varsAt = (step: { frames: { func: string; vars: [string, Value][] }[] }) =>
  Object.fromEntries(step.frames[step.frames.length - 1]!.vars.map(([n, v]) => [n, prim(v)]));

describe('JS trace instrumentation', () => {
  it('keeps line numbers and records each statement with the variables in scope', () => {
    const steps = trace('let a = 1;\nlet b = 2;\na = a + b;\n');
    // The last step is the program's end, on its last line, after that line has run.
    expect(steps.map((s) => s.line)).toEqual([1, 2, 3, 3]);
    // Before line 3 runs, a is 1 and b is 2; b was not yet initialised at line 1.
    expect(varsAt(steps[2]!)).toMatchObject({ a: '1', b: '2' });
    expect(steps[3]).toMatchObject({ event: 'return', note: 'end' });
    expect(varsAt(steps[3]!)).toMatchObject({ a: '3' });
  });

  it('gives each call a frame and notes what it returns', () => {
    const steps = trace('function sq(n) {\n  return n * n;\n}\nconst r = sq(4);\n');
    const inside = steps.find((s) => s.line === 2 && s.event === 'line')!;
    expect(inside.frames.map((f) => f.func)).toEqual(['Global', 'sq']);
    expect(varsAt(inside)).toMatchObject({ n: '4' });
    const ret = steps.find((s) => s.event === 'return')!;
    expect(ret.note).toBe('returns 16');
  });

  it('handles arrow functions with expression bodies and loops', () => {
    const steps = trace('const add = (x, y) => x + y;\nlet t = 0;\nfor (let i = 0; i < 3; i++) {\n  t = add(t, i);\n}\n');
    const line4 = steps.filter((s) => s.line === 4 && s.event === 'line');
    expect(line4).toHaveLength(3);
    expect(steps.some((s) => s.event === 'return' && s.note === 'returns 3')).toBe(true);
  });

  it('ends a function with no value on a return step that sees its last line', () => {
    const steps = trace(
      ['let count = 0;', 'function bump(by) {', '  if (by < 0) return;', '  let next = count + by;', '  count = next;', '}', 'bump(-1);', 'bump(2); // done'].join('\n'),
    );
    const returns = steps.filter((s) => s.event === 'return');
    expect(returns.map((s) => [s.line, s.frames[s.frames.length - 1]!.func, s.note])).toEqual([
      [3, 'bump', undefined],
      [6, 'bump', undefined],
      [8, 'Global', 'end'],
    ]);
    expect(varsAt(returns[1]!)).toMatchObject({ by: '2', next: '2' });
    expect(varsAt(returns[2]!)).toMatchObject({ count: '2' });
  });

  it('shares one heap object between two names', () => {
    const steps = trace('const a = [1, 2];\nconst b = a;\nb.push(3);\n');
    const last = steps[steps.length - 1]!;
    const vars = Object.fromEntries(last.frames[0]!.vars);
    expect(vars.a).toEqual(vars.b);
    expect(vars.a!.k).toBe('r');
  });

  it('leaves code without statements to trace alone, and still parses', () => {
    expect(() => trace('')).not.toThrow();
    expect(() => trace('// just a comment\n')).not.toThrow();
  });

  it('starts recording at the first breakpoint reached', () => {
    const code = 'let t = 0;\nfor (let i = 0; i < 5; i++) {\n  t += i;\n}\nconsole.log(t);\n';
    const data = traceData(code, [5]);
    expect(data.steps[0]!.line).toBe(5);
    expect(data.skipped).toBeGreaterThan(5);
    expect(traceData(code, [99]).steps).toHaveLength(0);
  });

  it('keeps an object the same id at every step', () => {
    const steps = trace('const a = [];\na.push(1);\na.push(2);\n');
    const ids = steps.flatMap((st) => st.frames.at(-1)!.vars.filter(([n]) => n === 'a').map(([, v]) => (v.k === 'r' ? v.id : -1)));
    expect(ids.length).toBeGreaterThan(1);
    expect(new Set(ids).size).toBe(1);
  });
});
