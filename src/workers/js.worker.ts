/**
 * JavaScript, run the way a judge runs Node: a CommonJS-style script with `require`, `process`
 * and `console`, reading stdin from the Test Input. What students reach for is shimmed:
 * `require('fs').readFileSync(0 | '/dev/stdin' | name)`, `writeFileSync` / `appendFileSync`
 * against the data files, `require('readline').createInterface` (line events, then close;
 * `question`; `for await`), `process.stdin.on('data' | 'end')`, `process.stdout.write`,
 * `process.exit`. `input()` and `prompt()` are there too, for a program written for a browser.
 *
 * The run ends when the main code has returned and nothing is pending: no timers, no readline
 * still delivering lines, no stdin listeners waiting for data — as Node's event loop would.
 */
import { Parser } from 'acorn';
import type { EndReason, RunFile, RunRequest } from '../ide/runner/protocol';
import { RESULT_MAX_FILE_BYTES, RESULT_MAX_FILES } from '../ide/runner/protocol';
import { PARSE_OPTIONS, instrumentJs } from '../ide/trace/jsInstrument';
import { InputQueue, Output, OutputLimitError, fromUtf8, onMessages, post, utf8 } from './common';
import { format, inspect } from './js/inspect';
import { JsTracer, TraceLimit } from './js/traceRuntime';
import { TraceSink } from './traceSink';

class ExitSignal {
  constructor(readonly code: number) {}
}

const realSetTimeout = self.setTimeout.bind(self);
const realClearTimeout = self.clearTimeout.bind(self);
const realSetInterval = self.setInterval.bind(self);
const realClearInterval = self.clearInterval.bind(self);

onMessages(async (m) => {
  if (m.type === 'init') return post({ type: 'ready' });
  if (m.type === 'run') run(m.id, m);
});

function run(id: number, req: RunRequest): void {
  const out = new Output();
  const input = new InputQueue(req.input);
  const files = new Map<string, Uint8Array>(req.files.map((f) => [normal(f.name), f.data]));
  let finished = false;
  let pending = 0;
  let exitCode = 0;
  const timers = new Map<number, 'timeout' | 'interval'>();
  const tracer = req.trace ? new JsTracer(req.traceMaxSteps, () => out.chars, { sink: new TraceSink(post), breakpoints: req.breakpoints }) : null;
  let reason: EndReason | undefined;

  const writeOut = (s: string) => out.write('out', s);
  const writeErr = (s: string) => out.write('err', s);
  const echoLine = (s: string) => {
    if (req.echo) out.write('echo', s + '\n');
  };

  // ── ending ──
  const finish = (code: number, error?: unknown) => {
    if (finished) return;
    finished = true;
    for (const [t, kind] of timers) (kind === 'timeout' ? realClearTimeout : realClearInterval)(t);
    timers.clear();
    if (error !== undefined) {
      exitCode = 1;
      try {
        reportError(error);
      } catch {
        /* capped */
      }
    } else {
      exitCode = code;
      reason ??= code === 0 ? { kind: 'ok' } : { kind: 'exit', code };
    }
    try {
      out.flush();
    } catch {
      /* capped */
    }
    tracer?.end();
    const result: RunFile[] = [];
    const skipped: string[] = [];
    for (const [name, data] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
      if (result.length >= RESULT_MAX_FILES || data.length > RESULT_MAX_FILE_BYTES) skipped.push(name);
      else result.push({ name, data: data.slice() });
    }
    post({ type: 'files', files: result, skipped });
    post({ type: 'done', id, exitCode, reason });
  };

  /** Run something on the program's behalf, ending the run as Node would if it throws. */
  const guard = (fn: () => void): void => {
    if (finished) return;
    try {
      fn();
    } catch (e) {
      handleThrow(e);
    }
    checkDone();
  };

  const handleThrow = (e: unknown) => {
    if (e instanceof ExitSignal) return finish(e.code);
    if (e instanceof OutputLimitError) return finish(1);
    if (e instanceof TraceLimit) {
      out.flush();
      post({ type: 'info', s: `\n[Trace stopped the program after ${req.traceMaxSteps.toLocaleString()} steps]\n` });
      reason = { kind: 'trace-limit', steps: req.traceMaxSteps };
      return finish(1);
    }
    tracer?.exception(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    finish(1, e);
  };

  let checkQueued = false;
  const checkDone = () => {
    if (finished || checkQueued) return;
    checkQueued = true;
    // A macrotask later, so every promise the last callback settled has run its handlers.
    realSetTimeout(() => {
      checkQueued = false;
      if (!finished && pending === 0 && timers.size === 0) finish(process.exitCode ?? 0);
    }, 0);
  };

  const reportError = (e: unknown) => {
    let text: string;
    if (e instanceof Error) {
      const frames = (e.stack ?? '')
        .split('\n')
        .map((l) => /main\.js:(\d+):(\d+)/.exec(l))
        .filter((x): x is RegExpExecArray => !!x)
        .map((x) => `    at main.js line ${x[1]}`);
      text = `${e.name}: ${e.message}\n${frames.join('\n')}`;
      const first = /main\.js:(\d+):(\d+)/.exec(e.stack ?? '');
      if (first) post({ type: 'diagnostics', items: [{ line: Number(first[1]), severity: 'error', message: `${e.name}: ${e.message}` }] });
      reason = { kind: 'exception', name: e.name, message: e.message, line: first ? Number(first[1]) : undefined };
    } else {
      text = `Uncaught ${inspect(e)}`;
      reason = { kind: 'exception', name: 'Uncaught', message: inspect(e) };
    }
    out.flush();
    out.write('err', `${text.trimEnd()}\n`);
  };

  // ── timers ──
  const wrapTimer = (kind: 'timeout' | 'interval') =>
    (fn: unknown, ms?: number, ...args: unknown[]): number => {
      if (typeof fn !== 'function') throw new TypeError('The "callback" argument must be of type function');
      const handle: number = (kind === 'timeout' ? realSetTimeout : realSetInterval)(() => {
        if (kind === 'timeout') timers.delete(handle);
        guard(() => (fn as (...a: unknown[]) => void)(...args));
      }, ms);
      timers.set(handle, kind);
      return handle;
    };
  const clear = (handle: unknown) => {
    const kind = timers.get(handle as number);
    if (!kind) return;
    timers.delete(handle as number);
    (kind === 'timeout' ? realClearTimeout : realClearInterval)(handle as number);
    checkDone();
  };

  // ── stdin, readline ──
  type Listener = (...a: unknown[]) => void;
  class Emitter {
    private ls = new Map<string, Listener[]>();
    on(ev: string, fn: Listener) {
      (this.ls.get(ev) ?? this.ls.set(ev, []).get(ev)!).push(fn);
      this.listened(ev);
      return this;
    }
    addListener(ev: string, fn: Listener) {
      return this.on(ev, fn);
    }
    once(ev: string, fn: Listener) {
      const w: Listener = (...a) => {
        this.off(ev, w);
        fn(...a);
      };
      return this.on(ev, w);
    }
    off(ev: string, fn: Listener) {
      const l = this.ls.get(ev);
      if (l) this.ls.set(ev, l.filter((x) => x !== fn));
      return this;
    }
    removeListener(ev: string, fn: Listener) {
      return this.off(ev, fn);
    }
    removeAllListeners(ev?: string) {
      if (ev) this.ls.delete(ev);
      else this.ls.clear();
      return this;
    }
    emit(ev: string, ...a: unknown[]) {
      for (const fn of [...(this.ls.get(ev) ?? [])]) fn(...a);
      return true;
    }
    protected listened(_ev: string) {}
  }

  class Stdin extends Emitter {
    private started = false;
    private encoding: string | null = null;
    isTTY = false;
    fd = 0;
    setEncoding(e: string) {
      this.encoding = e;
      return this;
    }
    resume() {
      this.start();
      return this;
    }
    pause() {
      return this;
    }
    protected listened(ev: string) {
      if (ev === 'data' || ev === 'end' || ev === 'readable') this.start();
    }
    private start() {
      if (this.started) return;
      this.started = true;
      pending++;
      realSetTimeout(() => {
        guard(() => {
          const rest = input.rest();
          if (rest) this.emit('data', this.encoding ? rest : new TextEncoderBuffer(rest));
          this.emit('end');
          this.emit('close');
        });
        pending--;
        checkDone();
      }, 0);
    }
    read() {
      const rest = input.rest();
      return rest || null;
    }
    [Symbol.asyncIterator]() {
      let sent = false;
      return {
        next: async () => {
          if (sent) return { done: true, value: undefined };
          sent = true;
          const rest = input.rest();
          return rest ? { done: false, value: rest } : { done: true, value: undefined };
        },
      };
    }
  }
  /** What `data` hands over without setEncoding: something whose toString() is the text. */
  class TextEncoderBuffer {
    constructor(private readonly s: string) {}
    toString() {
      return this.s;
    }
    get length() {
      return utf8.encode(this.s).length;
    }
  }

  const readline = {
    createInterface(_opts?: unknown) {
      class Interface extends Emitter {
        closed = false;
        private delivering = false;
        private prompt_ = '> ';
        terminal = false;
        constructor() {
          super();
          pending++;
        }
        protected listened(ev: string) {
          if (ev === 'line') this.deliver();
        }
        private deliver() {
          if (this.delivering) return;
          this.delivering = true;
          const next = () => {
            if (this.closed) return;
            guard(() => {
              const l = input.line();
              if (l === null) return this.close();
              this.emit('line', l);
            });
            if (!this.closed && !finished) realSetTimeout(next, 0);
          };
          realSetTimeout(next, 0);
        }
        question(q: unknown, a?: unknown, b?: unknown) {
          const cb = (typeof a === 'function' ? a : b) as ((s: string) => void) | undefined;
          writeOut(String(q));
          const l = input.line();
          if (l !== null) echoLine(l);
          if (cb) {
            pending++;
            realSetTimeout(() => {
              pending--;
              guard(() => (l === null ? this.close() : cb(l)));
            }, 0);
            return;
          }
          return l === null ? Promise.reject(new Error('No more lines in the Test Input')) : Promise.resolve(l);
        }
        setPrompt(p: string) {
          this.prompt_ = p;
        }
        getPrompt() {
          return this.prompt_;
        }
        prompt() {
          writeOut(this.prompt_);
        }
        write(s: unknown) {
          writeOut(String(s));
        }
        pause() {
          return this;
        }
        resume() {
          return this;
        }
        close() {
          if (this.closed) return;
          this.closed = true;
          this.emit('close');
          pending--;
          checkDone();
        }
        [Symbol.asyncIterator]() {
          const self_ = this;
          return {
            next: async () => {
              const l = self_.closed ? null : input.line();
              if (l === null) {
                self_.close();
                return { done: true, value: undefined };
              }
              return { done: false, value: l };
            },
            return: async () => {
              self_.close();
              return { done: true, value: undefined };
            },
          };
        }
      }
      return new Interface();
    },
  };

  // ── fs, path, os, util ──
  const enoent = (p: string, op: string) => Object.assign(new Error(`ENOENT: no such file or directory, ${op} '${p}'`), { code: 'ENOENT', errno: -2, syscall: op, path: p });
  const isStdin = (p: unknown) => p === 0 || p === '/dev/stdin';
  const asText = (d: Uint8Array, enc: unknown) => (enc ? fromUtf8(d) : new BufferLike(d));
  const encOf = (o: unknown) => (typeof o === 'string' ? o : (o as { encoding?: string } | undefined)?.encoding);
  const toBytes = (data: unknown) => (data instanceof Uint8Array ? data : utf8.encode(String(data)));
  const fs = {
    readFileSync(p: unknown, o?: unknown) {
      if (isStdin(p)) {
        const rest = input.rest();
        return encOf(o) ? rest : new BufferLike(utf8.encode(rest));
      }
      const d = files.get(normal(String(p)));
      if (!d) throw enoent(String(p), 'open');
      return asText(d, encOf(o));
    },
    writeFileSync(p: unknown, data: unknown) {
      if (p === 1 || p === '/dev/stdout') return writeOut(String(data));
      if (p === 2 || p === '/dev/stderr') return writeErr(String(data));
      files.set(normal(String(p)), toBytes(data));
    },
    appendFileSync(p: unknown, data: unknown) {
      const name = normal(String(p));
      const old = files.get(name) ?? new Uint8Array();
      const add = toBytes(data);
      const both = new Uint8Array(old.length + add.length);
      both.set(old);
      both.set(add, old.length);
      files.set(name, both);
    },
    existsSync: (p: unknown) => isStdin(p) || files.has(normal(String(p))) || [...files.keys()].some((k) => k.startsWith(normal(String(p)) + '/')),
    unlinkSync(p: unknown) {
      if (!files.delete(normal(String(p)))) throw enoent(String(p), 'unlink');
    },
    readdirSync(p: unknown = '.') {
      const dir = normal(String(p));
      const prefix = dir ? dir + '/' : '';
      const names = new Set<string>();
      for (const k of files.keys()) if (k.startsWith(prefix)) names.add(k.slice(prefix.length).split('/')[0]!);
      return [...names].sort();
    },
    mkdirSync() {},
    statSync(p: unknown) {
      const d = files.get(normal(String(p)));
      if (!d) throw enoent(String(p), 'stat');
      return { size: d.length, isFile: () => true, isDirectory: () => false };
    },
    readFile(p: unknown, o: unknown, cb?: unknown) {
      const done = (typeof o === 'function' ? o : cb) as (e: unknown, d?: unknown) => void;
      let r: unknown, err: unknown = null;
      try {
        r = fs.readFileSync(p, typeof o === 'function' ? undefined : o);
      } catch (e) {
        err = e;
      }
      wrapTimer('timeout')(() => done(err, r), 0);
    },
    writeFile(p: unknown, d: unknown, o: unknown, cb?: unknown) {
      const done = (typeof o === 'function' ? o : cb) as ((e: unknown) => void) | undefined;
      fs.writeFileSync(p, d);
      if (done) wrapTimer('timeout')(() => done(null), 0);
    },
    promises: {} as Record<string, unknown>,
  };
  fs.promises = {
    readFile: async (p: unknown, o?: unknown) => fs.readFileSync(p, o),
    writeFile: async (p: unknown, d: unknown) => fs.writeFileSync(p, d),
    appendFile: async (p: unknown, d: unknown) => fs.appendFileSync(p, d),
  };
  const path = {
    sep: '/',
    join: (...p: string[]) => p.filter(Boolean).join('/').replace(/\/+/g, '/'),
    resolve: (...p: string[]) => '/work/' + normal(p.join('/')),
    basename: (p: string, ext?: string) => {
      const b = p.split('/').pop() ?? '';
      return ext && b.endsWith(ext) ? b.slice(0, -ext.length) : b;
    },
    dirname: (p: string) => p.split('/').slice(0, -1).join('/') || '.',
    extname: (p: string) => /\.[^./]*$/.exec(p)?.[0] ?? '',
  };
  const os = { EOL: '\n', platform: () => 'linux', cpus: () => [{}] };
  const util = { format, inspect: (v: unknown, o?: { depth?: number }) => inspect(v, o?.depth ?? 2, new Set(), false), promisify: (fn: (...a: unknown[]) => void) => (...a: unknown[]) => new Promise((res, rej) => fn(...a, (e: unknown, v: unknown) => (e ? rej(e) : res(v)))) };

  const stdin = new Stdin();
  const process = {
    argv: ['node', '/work/main.js'],
    env: {} as Record<string, string>,
    platform: 'linux',
    version: 'v22.15.0',
    versions: { node: '22.15.0' },
    exitCode: undefined as number | undefined,
    stdin,
    stdout: { write: (s: unknown) => (writeOut(String(s)), true), isTTY: false, columns: 80 },
    stderr: { write: (s: unknown) => (writeErr(String(s)), true), isTTY: false },
    exit: (code?: number) => {
      throw new ExitSignal(code ?? process.exitCode ?? 0);
    },
    nextTick: (fn: (...a: unknown[]) => void, ...a: unknown[]) => queueMicrotask(() => guard(() => fn(...a))),
    hrtime: Object.assign((prev?: [number, number]) => {
      const t = performance.now();
      const s = Math.floor(t / 1000);
      const ns = Math.floor((t % 1000) * 1e6);
      return prev ? [s - prev[0], ns - prev[1]] : [s, ns];
    }, { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) }),
    memoryUsage: () => ({ heapUsed: 0, rss: 0 }),
    cwd: () => '/work',
    on: () => process,
  };

  const modules: Record<string, unknown> = { fs, readline, path, os, util, process };
  const require = (name: string) => {
    const key = String(name).replace(/^node:/, '');
    if (key === 'readline/promises') return readline;
    if (key === 'fs/promises') return fs.promises;
    if (Object.hasOwn(modules, key)) return modules[key];
    throw Object.assign(new Error(`Cannot find module '${name}' (only fs, readline, path, os and util are available here)`), { code: 'MODULE_NOT_FOUND' });
  };

  const console_ = {
    log: (...a: unknown[]) => writeOut(format(...a) + '\n'),
    info: (...a: unknown[]) => writeOut(format(...a) + '\n'),
    debug: (...a: unknown[]) => writeOut(format(...a) + '\n'),
    error: (...a: unknown[]) => writeErr(format(...a) + '\n'),
    warn: (...a: unknown[]) => writeErr(format(...a) + '\n'),
    table: (v: unknown) => writeOut(inspect(v) + '\n'),
    dir: (v: unknown) => writeOut(inspect(v, 2, new Set(), false) + '\n'),
  };
  const lineReader = (q?: unknown) => {
    if (q !== undefined) writeOut(String(q));
    const l = input.line();
    if (l !== null) echoLine(l);
    return l;
  };

  // ── run ──
  self.addEventListener('unhandledrejection', (e) => {
    e.preventDefault();
    if (!finished) handleThrow(e.reason);
  });

  try {
    Parser.parse(req.code, PARSE_OPTIONS);
  } catch (e) {
    const err = e as SyntaxError & { loc?: { line: number; column: number } };
    const msg = err.message.replace(/\s*\(\d+:\d+\)$/, '');
    post({ type: 'diagnostics', items: [{ line: err.loc?.line ?? 1, col: (err.loc?.column ?? 0) + 1, severity: 'error', message: `SyntaxError: ${msg}` }] });
    out.write('err', `main.js:${err.loc?.line ?? 1}\nSyntaxError: ${msg}\n`);
    reason = { kind: 'compile', errors: 1, first: `SyntaxError: ${msg}`, line: err.loc?.line ?? 1 };
    return finish(1);
  }

  let source = req.code.replace(/^#!.*/, '');
  if (tracer) source = instrumentJs(source);
  const params = ['require', 'module', 'exports', '__filename', '__dirname', 'process', 'console', 'input', 'prompt', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate', 'Buffer', '__t', '__enter', '__exit', '__r', '__v'];
  const module = { exports: {} };
  const traceApi = tracer?.api() ?? { __t() {}, __enter() {}, __exit() {}, __r: (_l: number, v: unknown) => v, __v() {} };
  const args = [
    require, module, module.exports, '/work/main.js', '/work', process, console_, lineReader, lineReader,
    wrapTimer('timeout'), wrapTimer('interval'), clear, clear, (fn: () => void, ...a: unknown[]) => wrapTimer('timeout')(fn, 0, ...a),
    { from: (s: unknown) => new BufferLike(toBytes(s)) },
    traceApi.__t, traceApi.__enter, traceApi.__exit, traceApi.__r, traceApi.__v,
  ];
  post({ type: 'status', text: 'Running…' });
  guard(() => {
    // Indirect eval, with the program's first line on the wrapper's first line, so the line
    // numbers in an error's stack are the student's own.
    const fn = (0, eval)(`(function(${params.join(',')}){${source}\n})\n//# sourceURL=main.js`) as (...a: unknown[]) => void;
    fn(...args);
  });
}

/** A Buffer stand-in: enough for `.toString()`, `.length` and indexing in what students write. */
class BufferLike extends Uint8Array {
  constructor(d: Uint8Array) {
    super(d);
  }
  override toString(): string {
    return fromUtf8(this);
  }
}

function normal(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/work\//, '').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
}
