import { describe, expect, it } from 'vitest';
import { instrumentJs } from '../src/ide/trace/jsInstrument';
import { JsTracer } from '../src/workers/js/traceRuntime';
import type { Value } from '../src/ide/trace/format';

/** Instruments `code`, runs it, and returns the trace. */
function trace(code: string) {
  const tracer = new JsTracer(5000, () => 0);
  const api = tracer.api();
  const src = instrumentJs(code);
  new Function('__t', '__enter', '__exit', '__r', src)(api.__t, api.__enter, api.__exit, api.__r);
  return tracer.data().steps;
}

const prim = (v: Value | undefined) => (v && v.k === 'p' ? v.v : undefined);
const varsAt = (step: { frames: { func: string; vars: [string, Value][] }[] }) =>
  Object.fromEntries(step.frames[step.frames.length - 1]!.vars.map(([n, v]) => [n, prim(v)]));

describe('JS trace instrumentation', () => {
  it('keeps line numbers and records each statement with the variables in scope', () => {
    const steps = trace('let a = 1;\nlet b = 2;\na = a + b;\n');
    expect(steps.map((s) => s.line)).toEqual([1, 2, 3]);
    // Before line 3 runs, a is 1 and b is 2; b was not yet initialised at line 1.
    expect(varsAt(steps[2]!)).toMatchObject({ a: '1', b: '2' });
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
    const line4 = steps.filter((s) => s.line === 4);
    expect(line4).toHaveLength(3);
    expect(steps.some((s) => s.event === 'return' && s.note === 'returns 3')).toBe(true);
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
});
