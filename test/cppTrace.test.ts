/**
 * C++ trace: the instrumenter's output is compiled with the recorder by the real Clang 8 and lld
 * (public/runtimes/wasm-clang, from scripts/copy-runtimes.mjs) and run, and the steps it reports are
 * checked. Skipped when the toolchain has not been fetched.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Language, Parser } from 'web-tree-sitter';
import { cleanCppType, instrumentCpp, tidyStep, TraceStream, tracedProgram } from '../src/workers/cpp/cppTrace';
import { Session, type Toolchain } from '../src/workers/cpp/wasmClang';
import type { TraceStep, Value } from '../src/ide/trace/format';

const DIR = 'public/runtimes/wasm-clang/';
const haveClang = existsSync(`${DIR}clang`) && existsSync(`${DIR}lld`);

let parser: Parser;
let toolchain: Toolchain;

beforeAll(async () => {
  await Parser.init();
  parser = new Parser();
  parser.setLanguage(await Language.load('node_modules/tree-sitter-cpp/tree-sitter-cpp.wasm'));
  if (haveClang) {
    toolchain = {
      memfs: await WebAssembly.compile(readFileSync(`${DIR}memfs`)),
      clang: await WebAssembly.compile(readFileSync(`${DIR}clang`)),
      lld: await WebAssembly.compile(readFileSync(`${DIR}lld`)),
      sysroot: new Uint8Array(readFileSync(`${DIR}sysroot.tar`)),
    };
  }
});

function instrument(code: string): string {
  const r = instrumentCpp(code, parser);
  if ('reason' in r) throw new Error(r.reason);
  return r.code;
}

type Step = Omit<TraceStep, 'out'>;

async function trace(code: string, input = '', maxSteps = 5000, breakpoints: number[] = []): Promise<{ steps: Step[]; out: string; err: string; limit: boolean; skipped: number }> {
  const session = await Session.create(toolchain);
  const inst = instrumentCpp(code, parser);
  if ('reason' in inst) throw new Error(inst.reason);
  const built = await session.build('main.cpp', tracedProgram(inst.code, maxSteps, { breakpoints, globals: inst.globals }));
  if (!built.ok || !built.program) throw new Error(`traced build failed:\n${built.log}`);
  const steps: Step[] = [];
  let out = '';
  let err = '';
  let limit = false;
  let skipped = 0;
  const stream = new TraceStream(
    (json) => (json.startsWith('s') ? (skipped = Number(json.slice(1))) : steps.push(tidyStep(JSON.parse(json)))),
    () => {
      limit = true;
    },
  );
  let stdin = new TextEncoder().encode(input);
  await session.run(built.program, {
    write: (fd, text) => {
      if (fd === 2) err += stream.write(text);
      else out += text;
    },
    read: (max) => {
      const chunk = stdin.subarray(0, max);
      stdin = stdin.subarray(chunk.length);
      return chunk;
    },
  });
  return { steps, out, err, limit, skipped };
}

/** A frame's variables as name → shown text (references as `#id`). */
function vars(step: Step, frame = -1): Record<string, string> {
  const f = step.frames.at(frame)!;
  return Object.fromEntries(f.vars.map(([n, v]) => [n, show(v)]));
}

function show(v: Value): string {
  return v.k === 'p' ? v.v : `#${v.id}`;
}

/** A heap object's items (or attrs) as text. */
function heap(step: Step, v: Value | undefined): unknown {
  if (!v || v.k !== 'r') return undefined;
  const o = step.heap[v.id]!;
  if (o.attrs) return Object.fromEntries(o.attrs.map(([k, x]) => [k, show(x)]));
  if (o.entries) return o.entries.map(([k, x]) => [show(k), show(x)]);
  return o.items?.map(show);
}

function varValue(step: Step, name: string, frame = -1): Value | undefined {
  return step.frames.at(frame)!.vars.find(([n]) => n === name)?.[1];
}

describe('instrumentCpp', () => {
  it('keeps every line where it was', () => {
    const code = `#include <iostream>
using namespace std;
int f(int a) {
  if (a > 1) return a * f(a - 1);
  else return 1;
}
int main() {
  int n;
  cin >> n;
  for (int i = 0; i < n; i++) cout << f(i) << endl;
}
`;
    const out = instrument(code);
    expect(out.split('\n').length).toBe(code.split('\n').length);
    expect(out).toContain('__mc::__F __mc_f("f");');
    // n is shown only once `cin >> n;` has mentioned it.
    expect(out.split('\n')[8]).toMatch(/__mc::__l\(9, ""\); cin >> n;/);
    expect(out.split('\n')[9]).toMatch(/__mc::__l\(10, "n"/);
  });

  it('refuses a program with a syntax error', () => {
    expect(instrumentCpp('int main() { int x = ; }', parser)).toEqual({ reason: 'the program has a syntax error' });
  });

  it('cleans type names', () => {
    expect(cleanCppType('std::__2::vector<int, std::__2::allocator<int> >')).toBe('vector<int>');
    expect(cleanCppType('std::__2::map<std::__2::basic_string<char>, int, std::__2::less<std::__2::basic_string<char> >, std::__2::allocator<std::__2::pair<const std::__2::basic_string<char>, int> > >')).toBe('map<string, int>');
    expect(cleanCppType('std::__2::basic_string<char, std::__2::char_traits<char>, std::__2::allocator<char> >')).toBe('string');
    expect(cleanCppType('const char *')).toBe('const char*');
    expect(cleanCppType('(lambda at main.cpp:3:12)')).toBe('lambda');
    expect(cleanCppType('std::__2::pair<int, std::__2::basic_string<char> >')).toBe('pair<int, string>');
  });

  it('takes steps out of stderr however it is split', () => {
    const got: string[] = [];
    const s = new TraceStream((j) => got.push(j), () => got.push('LIMIT'));
    let shown = s.write('oops\x02');
    shown += s.write('T{"a":1}\nmore\x02T{"b"');
    shown += s.write(':2}\n\x02T!\n');
    expect(shown).toBe('oopsmore');
    expect(got).toEqual(['{"a":1}', '{"b":2}', 'LIMIT']);
  });
});

/** Builds and runs a program as written, for comparison. */
async function plain(code: string, input: string): Promise<string> {
  const session = await Session.create(toolchain);
  const built = await session.build('main.cpp', code);
  if (!built.ok || !built.program) throw new Error(`build failed:\n${built.log}`);
  let out = '';
  let stdin = new TextEncoder().encode(input);
  await session.run(built.program, {
    write: (fd, text) => {
      if (fd === 1) out += text;
    },
    read: (max) => {
      const chunk = stdin.subarray(0, max);
      stdin = stdin.subarray(chunk.length);
      return chunk;
    },
  });
  return out;
}

// Programs of many shapes (competition macros, C-style code, the standard library, classes and
// templates): each must build traced and print exactly what it prints untraced.
const FIXTURES = 'test/fixtures/cppTrace/';
describe.skipIf(!haveClang)('traced C++ programs of many shapes', { timeout: 60_000 }, () => {
  for (const name of readdirSync(FIXTURES).filter((f) => f.endsWith('.cpp'))) {
    it(name, async () => {
      const code = readFileSync(FIXTURES + name, 'utf8');
      const input = readFileSync(FIXTURES + name.replace(/\.cpp$/, '.in'), 'utf8');
      const traced = await trace(code, input);
      expect(traced.out).toBe(await plain(code, input));
      expect(traced.steps.length).toBeGreaterThan(10);
      expect(traced.err).toBe('');
    });
  }
});

describe.skipIf(!haveClang)('traced C++ programs', { timeout: 60_000 }, () => {
  it('records lines, variables, frames and returns', async () => {
    const { steps, out } = await trace(`#include <iostream>
using namespace std;
int fact(int n) {
  if (n <= 1) return 1;
  int r = n * fact(n - 1);
  return r;
}
int main() {
  int x = 4;
  double half = x / 8.0;
  string s = "hi";
  char c = 'q';
  bool b = x > 3;
  cout << fact(x) << endl;
  return 0;
}
`);
    expect(out).toBe('24\n');
    expect(steps[0]).toMatchObject({ line: 9, event: 'line' });
    const before = steps.find((s) => s.line === 14)!;
    expect(vars(before)).toEqual({ x: '4', half: '0.5', s: '"hi"', c: "'q'", b: 'true' });
    expect(before.frames.at(-1)!.vars.find(([n]) => n === 'half')![1]).toMatchObject({ t: 'double' });
    expect(before.frames.at(-1)!.vars.find(([n]) => n === 's')![1]).toMatchObject({ t: 'string' });
    // Deepest call: four frames, main's variables still shown below.
    const deepest = steps.reduce((a, s) => (s.frames.length > a.frames.length ? s : a));
    expect(deepest.frames.map((f) => f.func)).toEqual(['main', 'fact', 'fact', 'fact', 'fact']);
    expect(vars(deepest, 0).x).toBe('4');
    expect(vars(deepest).n).toBe('1');
    const returns = steps.filter((s) => s.event === 'return').map((s) => s.note);
    expect(returns).toEqual(['returns 1', 'returns 2', 'returns 6', 'returns 24', 'returns 0']);
  });

  it('ends a function with no value on a return step that sees its last line', async () => {
    const { steps, out } = await trace(`#include <iostream>
using namespace std;
int total = 0;
void bump(int by) {
  if (by < 0) return;
  int next = total + by;
  total = next;
}
int main() {
  int n = 1;
  bump(-1);
  bump(2);
  n++;
  cout << n << endl;
}
`);
    expect(out).toBe('2\n');
    const returns = steps.filter((s) => s.event === 'return');
    // `return;` on line 5, bump falling off its end (line 8), then main falling off its end.
    expect(returns.map((s) => [s.line, s.frames.at(-1)!.func])).toEqual([
      [5, 'bump'],
      [8, 'bump'],
      [15, 'main'],
    ]);
    expect(vars(returns[1]!)).toMatchObject({ by: '2', next: '2' });
    expect(vars(returns[2]!)).toMatchObject({ n: '2' });
    expect(steps.at(-1)).toBe(returns[2]);
  });

  it('shows containers, structs, pointers and references', async () => {
    const { steps } = await trace(`#include <vector>
#include <map>
#include <string>
using namespace std;
struct Node { int value; Node* next; };
struct Point { int x, y; static int count; };
int Point::count = 0;
void bump(int& n, vector<int>& v) {
  n++;
  v.push_back(n);
}
int main() {
  vector<int> v = {1, 2};
  map<string, int> m;
  m["a"] = 1;
  Node b{2, nullptr};
  Node a{1, &b};
  Point p{3, 4};
  int grid[2][3] = {{1, 2, 3}, {4, 5, 6}};
  pair<int, string> pr(7, "x");
  int k = 5;
  int* pk = &k;
  bump(k, v);
  return 0;
}
`);
    const inBump = steps.find((s) => s.line === 10)!;
    expect(inBump.frames.map((f) => f.func)).toEqual(['main', 'bump']);
    // The caller's k changed through the reference.
    expect(vars(inBump, 0).k).toBe('6');
    expect(vars(inBump).n).toBe('6');
    const last = steps.find((s) => s.line === 24)!;
    expect(heap(last, varValue(last, 'v'))).toEqual(['1', '2', '6']);
    expect(last.heap[(varValue(last, 'v') as { id: number }).id]!.t).toBe('vector<int>');
    expect(heap(last, varValue(last, 'm'))).toEqual([['"a"', '1']]);
    expect(heap(last, varValue(last, 'p'))).toEqual({ x: '3', y: '4' });
    expect(last.heap[(varValue(last, 'p') as { id: number }).id]!.t).toBe('Point');
    // a.next refers to the same object as b.
    const a = heap(last, varValue(last, 'a')) as Record<string, string>;
    expect(a.value).toBe('1');
    expect(a.next).toBe(show(varValue(last, 'b')!));
    expect(heap(last, varValue(last, 'b'))).toEqual({ value: '2', next: 'nullptr' });
    const rows = heap(last, varValue(last, 'grid')) as string[];
    expect(rows.map((r) => heap(last, { k: 'r', id: Number(r.slice(1)) }))).toEqual([['1', '2', '3'], ['4', '5', '6']]);
    expect(heap(last, varValue(last, 'pr'))).toEqual({ first: '7', second: '"x"' });
    expect(show(varValue(last, 'pk')!)).toMatch(/^0x[0-9a-f]+$/);
  });

  it('shows members through this, and stacks and queues', async () => {
    const { steps } = await trace(`#include <stack>
#include <queue>
using namespace std;
class Counter {
  int total = 0;
public:
  void add(int n) {
    total += n;
  }
  int get() const { return total; }
};
int main() {
  Counter c;
  c.add(3);
  stack<int> st;
  st.push(1); st.push(2);
  queue<char> q;
  q.push('a');
  int t = c.get();
  return t;
}
`);
    const inAdd = steps.find((s) => s.line === 8)!;
    expect(inAdd.frames.at(-1)!.func).toBe('add');
    expect(heap(inAdd, varValue(inAdd, 'this'))).toEqual({ total: '0' });
    const last = steps.find((s) => s.line === 20)!;
    expect(heap(last, varValue(last, 'st'))).toEqual(['1', '2']);
    expect(heap(last, varValue(last, 'q'))).toEqual(["'a'"]);
    expect(vars(last).t).toBe('3');
  });

  it('reads input, and keeps cout in step when it is not synced', async () => {
    const { steps, out } = await trace(`#include <iostream>
using namespace std;
int main() {
  ios::sync_with_stdio(false);
  int n;
  cin >> n;
  cout << "got " << n << "\\n";
  int sq = n * n;
  cout << sq << "\\n";
}
`, '7\n');
    expect(out).toBe('got 7\n49\n');
    expect(vars(steps.find((s) => s.line === 8)!)).toEqual({ n: '7' });
    expect(vars(steps.find((s) => s.line === 9)!)).toEqual({ n: '7', sq: '49' });
  });

  it('follows loops, switch, lambdas and shadowing', async () => {
    const { steps, out } = await trace(`#include <cstdio>
#include <vector>
#include <algorithm>
int main() {
  std::vector<int> v = {3, 1, 2};
  int i = 10;
  for (int i = 0; i < 2; i++) printf("%d", i);
  for (auto& e : v) e *= 2;
  std::sort(v.begin(), v.end(), [](int a, int b) {
    return a > b;
  });
  switch (i) {
    case 10: { int z = 1; i += z; break; }
    default: break;
  }
  int w = 0;
  while (w < 3) w++;
  do { w--; } while (w > 1);
  printf("\\n%d %d\\n", i, w);
}
`);
    expect(out).toBe('01\n11 1\n');
    const inFor = steps.filter((s) => s.line === 7);
    // The loop's own i hides main's.
    expect(inFor.map((s) => vars(s).i)).toContain('1');
    expect(inFor.every((s) => Object.keys(vars(s)).filter((k) => k === 'i').length === 1)).toBe(true);
    expect(steps.some((s) => s.frames.at(-1)!.func === 'lambda')).toBe(true);
    const sorted = steps.find((s) => s.line === 12)!;
    expect(heap(sorted, varValue(sorted, 'v'))).toEqual(['6', '4', '2']);
  });

  it('stops at the step limit', async () => {
    const { steps, limit, out } = await trace(`#include <cstdio>
int main() {
  long long n = 0;
  while (true) { n++; }
  printf("never\\n");
}
`, '', 50);
    expect(limit).toBe(true);
    expect(steps.length).toBe(50);
    expect(out).toBe('');
  });

  it('copes with templates, classes outside their definition, and smart pointers', async () => {
    const { steps } = await trace(`#include <memory>
#include <string>
template <class T> T twice(T v) { return v + v; }
template <class T> struct Box { T item; T get() const; };
template <class T> T Box<T>::get() const { return item; }
struct Shape { std::string name; virtual ~Shape() {} virtual int area() const { return 0; } };
struct Sq : Shape { int side; Sq(int s) : side(s) { name = "sq"; } int area() const override { return side * side; } };
struct Tool { static int made; static int count(); };
int Tool::made = 2;
int Tool::count() { return made; }
int main() {
  Box<std::string> b{"ab"};
  std::string got = b.get();
  std::unique_ptr<Sq> s = std::make_unique<Sq>(3);
  int a = s->area();
  int t = twice(a) + Tool::count();
  return 0;
}
`);
    const last = steps.find((s) => s.line === 17)!;
    expect(vars(last).got).toBe('"ab"');
    expect(heap(last, varValue(last, 's'))).toEqual({ name: '"sq"', side: '3' });
    expect(vars(last).t).toBe('20');
    expect(steps.some((s) => s.frames.at(-1)!.func === 'Box<T>::get')).toBe(true);
  });

  it.skipIf(!haveClang)('shows global variables in a Globals frame', async () => {
    const { steps } = await trace('#include <iostream>\nint counter = 1;\ndouble rate = 2.5;\nint main() {\n  counter = 7;\n  std::cout << counter;\n}\n');
    const last = steps[steps.length - 1]!;
    expect(last.frames[0]!.func).toBe('Globals');
    expect(vars(last, 0)).toMatchObject({ counter: '7', rate: '2.5' });
  });

  it.skipIf(!haveClang)('records nothing until a breakpoint line is reached', async () => {
    const code = '#include <iostream>\nint main() {\n  int t = 0;\n  for (int i = 0; i < 10; i++) {\n    t += i;\n  }\n  std::cout << t;\n}\n';
    const { steps, skipped, out } = await trace(code, '', 5000, [7]);
    expect(out).toBe('45');
    expect(skipped).toBeGreaterThan(10);
    expect(steps[0]!.line).toBe(7);
    expect((await trace(code, '', 5000, [99])).steps).toHaveLength(0);
  });
});
