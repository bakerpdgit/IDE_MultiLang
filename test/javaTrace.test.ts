/**
 * The Java trace instrumenter, checked by compiling what it produces with a desktop JDK and running
 * it: the recorder's steps arrive on stderr exactly as they would from TeaVM. Skips itself when no
 * `javac` is on the PATH (GitHub's Ubuntu runners have one).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Language, Parser } from 'web-tree-sitter';
import { beforeAll, describe, expect, it } from 'vitest';
import type { TraceStep, Value } from '../src/ide/trace/format';
import { COMMAND_CHAR } from '../src/workers/java/javaFileSystem';
import { instrumentJava, TRACE_LIMIT_CLASS, TRACE_SOURCE_PATH, traceSource } from '../src/workers/java/javaTrace';

const hasJdk = (() => {
  try {
    execFileSync('javac', ['-version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

let parser: Parser;

beforeAll(async () => {
  await Parser.init();
  parser = new Parser();
  parser.setLanguage(await Language.load('node_modules/tree-sitter-java/tree-sitter-java.wasm'));
});

function instrumented(code: string): { code: string; statics: boolean } {
  const r = instrumentJava(code, parser);
  if ('reason' in r) throw new Error(r.reason);
  return r;
}

function instrument(code: string): string {
  return instrumented(code).code;
}

interface Run {
  steps: TraceStep[];
  limited: boolean;
  stdout: string;
  stderr: string;
  /** Steps run before the first breakpoint (from the recorder's "s" message). */
  skipped: number;
}

/** Compiles the traced program with javac, runs it, and reads the steps back off stderr. */
function trace(code: string, maxSteps = 5000, input = '', breakpoints: number[] = []): Run {
  const dir = mkdtempSync(join(tmpdir(), 'mc-java-trace-'));
  try {
    const inst = instrumented(code);
    writeFileSync(join(dir, 'Main.java'), inst.code);
    writeFileSync(join(dir, TRACE_SOURCE_PATH), traceSource(maxSteps, { breakpoints, statics: inst.statics }));
    const compiled = spawnSync('javac', ['-encoding', 'UTF-8', '-d', dir, join(dir, 'Main.java'), join(dir, TRACE_SOURCE_PATH)], { encoding: 'utf8' });
    if (compiled.status !== 0) throw new Error(`javac refused the traced program:\n${compiled.stderr}\n${instrument(code)}`);
    const ran = spawnSync('java', ['-Dstderr.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-cp', dir, 'Main'], { encoding: 'utf8', input });
    const steps: TraceStep[] = [];
    let limited = false;
    let skipped = 0;
    let stderr = '';
    const marker = String.fromCharCode(COMMAND_CHAR) + 'T';
    let rest = ran.stderr;
    for (;;) {
      const at = rest.indexOf(marker);
      if (at < 0) break;
      stderr += rest.slice(0, at);
      const end = rest.indexOf('\n', at);
      const body = rest.slice(at + 2, end);
      if (body === '!') limited = true;
      else if (body.startsWith('s')) skipped = Number(body.slice(1));
      else steps.push({ ...(JSON.parse(body) as Omit<TraceStep, 'out'>), out: 0 });
      rest = rest.slice(end + 1);
    }
    return { steps, limited, skipped, stdout: ran.stdout, stderr: stderr + rest };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const prim = (v: Value | undefined) => (v && v.k === 'p' ? v.v : undefined);
const top = (s: TraceStep) => s.frames[s.frames.length - 1]!;
const varsAt = (s: TraceStep) => Object.fromEntries(top(s).vars.map(([n, v]) => [n, prim(v) ?? v]));

describe('Java trace instrumentation (text)', () => {
  it('keeps every line where it was', () => {
    const code = 'class Main {\n  public static void main(String[] a) {\n    int x = 1;\n    if (x > 0) x++;\n    else x--;\n    System.out.println(x);\n  }\n}\n';
    const out = instrument(code);
    expect(out.split('\n').length).toBe(code.split('\n').length);
    expect(out.split('\n')[3]).toContain('x++');
    expect(parser.parse(out)!.rootNode.hasError).toBe(false);
  });

  it('refuses a program with a package or a syntax error', () => {
    expect(instrumentJava('package a;\nclass Main {}\n', parser)).toHaveProperty('reason');
    expect(instrumentJava('class Main { void f( }\n', parser)).toHaveProperty('reason');
  });
});

describe.skipIf(!hasJdk)('Java trace under a desktop JDK', () => {
  it('records each statement with the variables surely assigned there', () => {
    const { steps, stdout } = trace(
      'class Main {\n  public static void main(String[] args) {\n    int a = 1;\n    int b;\n    b = 2;\n    a = a + b;\n    System.out.println(a);\n  }\n}\n',
    );
    expect(stdout.trim()).toBe('3');
    // The last step is main returning, on its closing brace, after line 7 has printed.
    expect(steps.map((s) => s.line)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(steps[5]!.event).toBe('return');
    expect(varsAt(steps[5]!)).toMatchObject({ a: '3', b: '2' });
    expect(varsAt(steps[1]!)).toEqual({ a: '1' });
    // b is read only once `b = 2;` has run.
    expect(varsAt(steps[3]!)).toMatchObject({ a: '1', b: '2' });
    expect(varsAt(steps[4]!)).toMatchObject({ a: '3' });
    expect(top(steps[4]!).vars.find(([n]) => n === 'a')![1]).toEqual({ k: 'p', t: 'int', v: '3' });
  });

  it('gives each call a frame and notes its return value', () => {
    const { steps } = trace(
      'class Main {\n  static int fact(int n) {\n    if (n <= 1) return 1;\n    return n * fact(n - 1);\n  }\n  public static void main(String[] args) {\n    int f = fact(3);\n    System.out.println(f);\n  }\n}\n',
    );
    const deepest = Math.max(...steps.map((s) => s.frames.length));
    expect(deepest).toBe(4);
    const inner = steps.find((s) => s.frames.length === 4)!;
    expect(inner.frames.map((f) => f.func)).toEqual(['main', 'fact', 'fact', 'fact']);
    const returns = steps.filter((s) => s.event === 'return').map((s) => s.note);
    expect(returns).toEqual(['returns 1', 'returns 2', 'returns 6', undefined]);
    expect(varsAt(steps[steps.length - 1]!)).toMatchObject({ f: '6' });
  });

  it('shows lists, maps, arrays and its own classes in the heap, aliases as one object', () => {
    const { steps } = trace(
      [
        'import java.util.*;',
        'class Point { int x; int y; Point(int x, int y) { this.x = x; this.y = y; } }',
        'class Point3 extends Point { int z = 7; Point3() { super(1, 2); } }',
        'record Pair(String a, int b) {}',
        'class Main {',
        '  public static void main(String[] args) {',
        '    List<Integer> nums = new ArrayList<>(List.of(1, 2));',
        '    List<Integer> alias = nums;',
        '    Map<String, Integer> m = new HashMap<>();',
        '    m.put("k", 5);',
        '    int[] arr = {4, 5};',
        '    Point3 p = new Point3();',
        '    Pair q = new Pair("hi", 3);',
        '    String s = "a\\"b";',
        '    char c = \'z\';',
        '    System.out.println(s);',
        '  }',
        '}',
      ].join('\n'),
    );
    const last = steps[steps.length - 1]!;
    const vars = Object.fromEntries(top(last).vars);
    expect(vars.nums).toEqual(vars.alias);
    const ref = (v: Value | undefined) => (v && v.k === 'r' ? last.heap[v.id]! : undefined);
    expect(ref(vars.nums)).toMatchObject({ t: 'ArrayList', items: [{ v: '1' }, { v: '2' }] });
    expect(ref(vars.m)).toMatchObject({ t: 'HashMap', entries: [[{ v: '"k"' }, { v: '5' }]] });
    expect(ref(vars.arr)).toMatchObject({ t: 'int[]', items: [{ t: 'int', v: '4' }, { t: 'int', v: '5' }] });
    expect(ref(vars.p)).toMatchObject({ t: 'Point3', attrs: [['x', { v: '1' }], ['y', { v: '2' }], ['z', { v: '7' }]] });
    expect(ref(vars.q)).toMatchObject({ t: 'Pair', attrs: [['a', { v: '"hi"' }], ['b', { v: '3' }]] });
    expect(prim(vars.s)).toBe('"a\\"b"');
    expect(vars.c).toEqual({ k: 'p', t: 'char', v: "'z'" });
    // Constructors are frames too, with `this`.
    const inCtor = steps.find((s) => top(s).func === 'Point')!;
    expect(top(inCtor).vars.map(([n]) => n)).toEqual(['this', 'x', 'y']);
  });

  it('follows loops, switches, try/catch, lambdas and anonymous classes', () => {
    const { steps, stdout } = trace(
      [
        'import java.util.function.*;',
        'class Main {',
        '  interface Shape { double area(); }',
        '  public static void main(String[] args) {',
        '    int total = 0;',
        '    for (int i = 0; i < 3; i++) total += i;',
        '    for (String w : new String[]{"a", "b"}) { total++; }',
        '    int k = 0;',
        '    while (k < 2) k++;',
        '    do { k--; } while (k > 0);',
        '    outer:',
        '    for (int i = 0; i < 2; i++) { for (int j = 0; j < 2; j++) { if (j == 1) continue outer; } }',
        '    int day = 2;',
        '    String name = switch (day) { case 1 -> "Mon"; case 2 -> { String t = "Tue"; yield t; } default -> "?"; };',
        '    switch (day) { case 2: int u = 1; total += u; break; default: break; }',
        '    try { int z = 1 / 0; } catch (ArithmeticException e) { total += 100; } finally { total++; }',
        '    Function<Integer, Integer> twice = n -> n * 2;',
        '    Supplier<Integer> s = () -> { int v = 21; return twice.apply(v); };',
        '    Shape sq = new Shape() { public double area() { double side = 2; return side * side; } };',
        '    System.out.println(total + " " + name + " " + s.get() + " " + sq.area());',
        '  }',
        '}',
      ].join('\n'),
    );
    expect(stdout.trim()).toBe('107 Tue 42 4.0');
    const funcs = new Set(steps.flatMap((s) => s.frames.map((f) => f.func)));
    expect([...funcs].sort()).toEqual(['area', 'lambda', 'main']);
    expect(steps.some((s) => s.line === 14 && top(s).vars.some(([n]) => n === 't'))).toBe(true);
    const area = steps.find((s) => top(s).func === 'area' && s.event === 'return')!;
    expect(area.note).toBe('returns 4.0');
  });

  it('ends a function with no value on a return step that sees its last line', () => {
    const { steps, stdout } = trace(
      [
        'class Main {',
        '  static int count;',
        '  static void bump(int by) {',
        '    if (by < 0) return;',
        '    count += by;',
        '  }',
        '  public static void main(String[] args) {',
        '    int n = 1;',
        '    bump(-1);',
        '    bump(2);',
        '    Runnable r = () -> { int k = 5; k++; };',
        '    r.run();',
        '    n++;',
        '  }',
        '}',
      ].join('\n'),
    );
    expect(stdout).toBe('');
    const returns = steps.filter((s) => s.event === 'return');
    // `return;` on line 4, bump falling off its end (line 6), the lambda's end, then main's.
    expect(returns.map((s) => [s.line, top(s).func])).toEqual([
      [4, 'bump'],
      [6, 'bump'],
      [11, 'lambda'],
      [14, 'main'],
    ]);
    expect(varsAt(returns[2]!)).toMatchObject({ k: '6' });
    expect(varsAt(returns[3]!)).toMatchObject({ n: '2' });
    expect(steps[steps.length - 1]).toBe(returns[3]);
  });

  it('adds no return step where javac would call it unreachable', () => {
    // Each of these ends where javac allows no statement after: the trace must still compile.
    const endings = [
      'while (true) { if (x > 3) return; x++; }',
      'for (;;) { x++; if (x > 3) break; }',
      'do { x++; } while (x < 3);',
      'if (x > 0) { return; } else { throw new RuntimeException("no"); }',
      'try { x++; return; } finally { x++; }',
      'switch (x) { case 1: return; default: return; }',
      'outer: while (x < 3) { x++; }',
      'synchronized (Main.class) { x++; }',
      'try { x++; } catch (RuntimeException e) { return; }',
    ];
    const methods = endings.map((end, i) => `  static void m${i}() {\n    int x = 1;\n    ${end}\n  }`).join('\n');
    const calls = endings.map((_, i) => `m${i}();`).join(' ');
    const { steps } = trace(`class Main {\n${methods}\n  public static void main(String[] args) {\n    ${calls}\n  }\n}\n`);
    expect(steps[steps.length - 1]!.event).toBe('return');
  });

  it('stops an endless loop at the step limit', () => {
    const { steps, limited, stderr } = trace('class Main {\n  public static void main(String[] args) {\n    int i = 0;\n    while (true) i++;\n  }\n}\n', 50);
    expect(steps).toHaveLength(50);
    expect(limited).toBe(true);
    expect(stderr).toContain(TRACE_LIMIT_CLASS);
  });

  it('is not caught by catch (Exception e)', () => {
    const { limited, stdout } = trace(
      'class Main {\n  public static void main(String[] args) {\n    try {\n      while (true) { int x = 1; }\n    } catch (Exception e) {\n      System.out.println("caught");\n    }\n  }\n}\n',
      20,
    );
    expect(limited).toBe(true);
    expect(stdout).not.toContain('caught');
  });

  it('shows static fields in a Statics frame', () => {
    const { steps } = trace('class Main {\n  static int count = 0;\n  static String name = "a";\n  public static void main(String[] args) {\n    count = 5;\n    System.out.println(count);\n  }\n}\n');
    const last = steps[steps.length - 1]!;
    expect(last.frames[0]!.func).toBe('Statics');
    const st = Object.fromEntries(last.frames[0]!.vars.map(([n, v]) => [n, v.k === 'p' ? v.v : '#']));
    expect(st['Main.count']).toBe('5');
    expect(st['Main.name']).toContain('a');
  });

  it('records nothing until a breakpoint line is reached, then counts from there', () => {
    const code = 'class Main {\n  public static void main(String[] args) {\n    int t = 0;\n    for (int i = 0; i < 10; i++) {\n      t += i;\n    }\n    System.out.println(t);\n  }\n}\n';
    const { steps, skipped, stdout } = trace(code, 5000, '', [7]);
    expect(stdout.trim()).toBe('45');
    expect(skipped).toBeGreaterThan(10);
    expect(steps[0]!.line).toBe(7);
    // A breakpoint never reached: nothing at all.
    expect(trace(code, 5000, '', [99]).steps).toHaveLength(0);
  });

  it('keeps an object the same id at every step', () => {
    const { steps } = trace('class Main {\n  public static void main(String[] args) {\n    int[] a = new int[2];\n    a[0] = 1;\n    a[1] = 2;\n  }\n}\n');
    const ids = steps.flatMap((st) => st.frames.at(-1)!.vars.filter(([n]) => n === 'a').map(([, v]) => (v.k === 'r' ? v.id : -1)));
    expect(ids.length).toBeGreaterThan(1);
    expect(new Set(ids).size).toBe(1);
  });
});
