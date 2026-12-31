/**
 * Python: Pyodide (CPython in WebAssembly), self-hosted under <base>runtimes/pyodide/, standard
 * library only. One Pyodide per worker, reused across runs and made to look fresh each time;
 * Stop terminates the worker and the page starts another.
 *
 * input() and sys.stdin read the Test Input. The program runs as main.py in /work, where the
 * data files are written before the run and read back after it (even when it fails).
 *
 * A program that imports tkinter or turtle also gets pythoncoder's tkinter package and CPython's
 * turtle.py (python/tk/setup.ts). Its drawing is posted to the page as `tk` batches, and the
 * clicks and keys the page sends back (`tk-events`) are handed to Python by the window's event
 * loop, which runs here a step at a time once the program's last line has run.
 */
import type { PyodideAPI } from 'pyodide';
import type { EndReason, RunRequest } from '../ide/runner/protocol';
import type { TraceStep } from '../ide/trace/format';
import { InputQueue, Output, OutputLimitError, StdinBytes, onMessages, post } from './common';
import { TraceSink } from './traceSink';
import { collectFiles, mountFiles, type EmFS } from './emfs';
import { TK_SETUP, usesTk } from './python/tk/setup';

const WORK = '/work';
const out = new Output();
let input = new StdinBytes(new InputQueue(''));
let echo = false;
let pyodide: Promise<PyodideAPI> | null = null;
let base = '';
/** The run's trace, when one is being recorded. */
let sink: TraceSink | null = null;

/** The most tkinter drawing one run may send the page (then it is stopped, like too much output). */
const TK_RUN_MAX_CHARS = 32 * 1024 * 1024;
/** Drawing is gathered for this long before it is posted, so a fast turtle is not a message per line. */
const TK_POST_EVERY_MS = 16;
const tk = {
  /** Operations not yet posted, each a JSON array without its brackets. */
  pending: [] as string[],
  lastPost: 0,
  chars: 0,
  /** Batches of clicks and keys from the page, each a JSON array. */
  events: [] as string[],
  /** Ends the event loop's wait early when the page sends something. */
  wake: null as (() => void) | null,
};

function tkPost(): void {
  if (tk.pending.length) post({ type: 'tk', ops: `[${tk.pending.join(',')}]` });
  tk.pending = [];
  tk.lastPost = performance.now();
}

/** Join JSON arrays into one, without parsing them. */
function joinArrays(parts: string[]): string {
  const inner = parts.map((p) => p.trim().slice(1, -1).trim()).filter(Boolean);
  return inner.length ? `[${inner.join(',')}]` : '';
}

/** Wait for the event loop's next turn, or until the page sends a click or a key. */
function tkPause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      tk.wake = null;
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    tk.wake = done;
  });
}

function emFs(py: PyodideAPI): EmFS {
  const FS = py.FS as unknown as EmFS & { isDir(mode: number): boolean };
  return FS;
}

function decoderSink(kind: 'out' | 'err') {
  const dec = new TextDecoder();
  return {
    write: (b: Uint8Array) => {
      try {
        out.write(kind, dec.decode(b, { stream: true }));
      } catch (e) {
        // Past the output cap the page is already terminating this worker; an error thrown out of
        // here would only be logged by Pyodide as a stream failure.
        if (!(e instanceof OutputLimitError)) throw e;
      }
      return b.length;
    },
    isatty: true,
  };
}

function load(): Promise<PyodideAPI> {
  pyodide ??= (async () => {
    post({ type: 'status', text: 'Loading Python…' });
    // No JSPI: the program is synchronous, and terminating a worker inside a JSPI call can take
    // the whole tab down in Chromium (seen in miniboard).
    const wasm = WebAssembly as unknown as Record<string, unknown>;
    for (const name of ['Suspending', 'Suspender', 'promising']) Reflect.deleteProperty(wasm, name);
    const indexURL = `${base}runtimes/pyodide/`;
    const { loadPyodide } = (await import(/* @vite-ignore */ `${indexURL}pyodide.mjs`)) as typeof import('pyodide');
    const py = await loadPyodide({ indexURL, packages: [], env: { HOME: WORK } });
    py.setStdout(decoderSink('out'));
    py.setStderr(decoderSink('err'));
    // sys.stdin hands out one line per read, as a terminal would, so input() and
    // sys.stdin.readline() can be mixed with sys.stdin.read().
    // `read`, not Pyodide's simpler `stdin` callback: that one reports the end of the input whenever
    // a read fills Python's 8 KB buffer part-way through a line, and keeps the rest of the line for
    // the next run.
    py.setStdin({
      read: (buffer: Uint8Array) => {
        const bytes = input.read(buffer.length);
        buffer.set(bytes);
        return bytes.length;
      },
      isatty: false,
    });
    py.registerJsModule('_ide', {
      echo: (s: string) => {
        if (echo) out.write('echo', s);
      },
      out_chars: () => out.chars,
      flush: () => out.flush(),
      // The recorder's steps, a JSON array at a time; false once the trace's size budget is spent.
      trace_part: (json: string) => {
        if (!sink) return false;
        for (const step of JSON.parse(String(json)) as TraceStep[]) if (!sink.add(step)) return false;
        return true;
      },
      // _coder_tk_host.py: tkinter's drawing, the page's clicks and keys, and real delays.
      tk_flush: (ops: string) => {
        const text = String(ops).trim();
        tk.chars += text.length;
        if (tk.chars > TK_RUN_MAX_CHARS) {
          out.flush();
          post({ type: 'info', s: '\n[Drawing limit reached: the program was stopped after drawing too much]\n' });
          post({ type: 'limit' });
          throw new OutputLimitError();
        }
        const inner = text.slice(1, -1).trim();
        if (inner) tk.pending.push(inner);
        if (performance.now() - tk.lastPost >= TK_POST_EVERY_MS) tkPost();
      },
      tk_poll: () => {
        const events = joinArrays(tk.events);
        tk.events = [];
        return events;
      },
      // A delay really passes (the worker spins; the page keeps painting), so an animation is seen.
      tk_sleep: (ms: number) => {
        tkPost();
        out.flush();
        const end = performance.now() + (Number(ms) || 0);
        while (performance.now() < end) {
          /* waiting */
        }
      },
    });
    py.FS.mkdirTree(WORK);
    py.runPython(SETUP);
    return py;
  })();
  return pyodide;
}

onMessages(async (m) => {
  if (m.type === 'init') {
    base = m.base;
    try {
      await load();
      post({ type: 'ready' });
    } catch (e) {
      post({ type: 'fatal', error: `Python could not be loaded: ${String(e)}` });
    }
    return;
  }
  if (m.type === 'tk-events') {
    tk.events.push(m.events);
    tk.wake?.();
    return;
  }
  if (m.type === 'run') await run(m.id, m);
});

async function run(id: number, req: RunRequest): Promise<void> {
  let py: PyodideAPI;
  try {
    py = await load();
  } catch (e) {
    post({ type: 'fatal', error: `Python could not be loaded: ${String(e)}` });
    return;
  }
  out.reset();
  input = new StdinBytes(new InputQueue(req.input));
  echo = req.echo;
  const fs = emFs(py);
  let exitCode = 1;
  let error: string | undefined;
  let reason: EndReason | undefined;
  sink = req.trace ? new TraceSink(post) : null;
  const pySources = req.files.filter((f) => f.name.endsWith('.py')).map((f) => new TextDecoder().decode(f.data));
  const tkKind = usesTk(req.code, ...pySources);
  tk.pending = [];
  tk.events = [];
  tk.chars = 0;
  tk.lastPost = performance.now();
  try {
    py.runPython(RESET);
    mountFiles(fs, WORK, req.files);
    py.runPython(`import os; os.chdir(${JSON.stringify(WORK)})`);
    if (tkKind) {
      post({ type: 'status', text: 'Loading tkinter…' });
      const { TK_FILES } = await import('./python/tk/sources');
      py.globals.set('__mc_tk_files__', JSON.stringify(TK_FILES));
      py.globals.set('__mc_turtle__', tkKind === 'turtle');
      py.runPython(TK_SETUP);
    }
    post({ type: 'status', text: 'Running…' });
    const runFn = py.globals.get('_ide_run') as (code: string, trace: boolean, max: number, breakpoints: string) => string;
    const result = JSON.parse(runFn(req.code, req.trace, req.traceMaxSteps, JSON.stringify(req.breakpoints))) as {
      exit: number;
      diag?: { line: number; col?: number; message: string };
      reason?: EndReason;
      trace?: { truncated: boolean; skipped: number };
    };
    exitCode = result.exit;
    reason = result.reason;
    if (result.diag) post({ type: 'diagnostics', items: [{ ...result.diag, severity: 'error' }] });
    if (sink && result.trace) {
      sink.skipped = result.trace.skipped;
      sink.end(result.trace.truncated);
      sink = null;
    }
    if (tkKind && exitCode === 0) {
      exitCode = await tkEventLoop(py);
      if (exitCode !== 0) reason = { kind: 'exception', name: 'Error', message: 'in a tkinter callback' };
    }
  } catch (e) {
    if (!(e instanceof OutputLimitError) && !String(e).includes('Output limit reached')) error = String(e);
  } finally {
    if (tkKind) {
      try {
        py.runPython('_ide_tk_end()');
      } catch {
        /* nothing left to end */
      }
      tkPost();
    }
    try {
      out.flush();
    } catch {
      /* capped */
    }
    try {
      py.runPython('_ide_after()');
      const { files, skipped } = collectFiles(fs, WORK, (rel) => rel === '__pycache__');
      post({ type: 'files', files, skipped }, files.map((f) => f.data.buffer as ArrayBuffer));
    } catch (e) {
      post({ type: 'info', s: `[Could not read the files back: ${String(e)}]\n` });
    }
  }
  if (sink) {
    sink.end(false);
    sink = null;
  }
  post({ type: 'done', id, exitCode, error, reason });
}

/**
 * After the program's last line: while a window is open that a click, a key or a timer could
 * still change, run its event loop a turn at a time, giving the worker's own event loop the gaps
 * between turns so the page's `tk-events` arrive. Ends when the window is closed, the program
 * quits, or (turtle) nothing is left that could happen; Stop terminates the worker as ever.
 */
async function tkEventLoop(py: PyodideAPI): Promise<number> {
  tkPost();
  if (!py.runPython('_ide_tk_wants_loop()')) return 0;
  tkPost();
  out.flush();
  post({ type: 'status', text: 'Running: the window is waiting for clicks and keys (close it or press Stop to end)' });
  for (;;) {
    let delay: number;
    try {
      delay = Number(py.runPython('_ide_tk_step()'));
    } catch (e) {
      if (e instanceof OutputLimitError || String(e).includes('Output limit reached')) throw e;
      out.flush();
      out.write('err', `${String(e).replace(/^PythonError:\s*/, '')}\n`);
      return 1;
    }
    tkPost();
    out.flush();
    if (!(delay >= 0)) return 0;
    await tkPause(delay * 1000);
  }
}

const RESET = String.raw`
import sys as _r_sys, importlib as _r_il
_r_sys.settrace(None)
_r_sys.dont_write_bytecode = True
import time as _r_time
if hasattr(_r_time, '_coder_real_sleep'):
    _r_time.sleep = _r_time._coder_real_sleep
del _r_time
for _r_name, _r_mod in list(_r_sys.modules.items()):
    _r_file = getattr(_r_mod, '__file__', None)
    if isinstance(_r_file, str) and not _r_file.startswith('/lib/'):
        _r_sys.modules.pop(_r_name, None)
_r_il.invalidate_caches()
_r_sys.argv = ['main.py']
# A new sys.stdin: the old one may hold input the last program read ahead, or be closed or replaced.
import io as _r_io
_r_raw = _r_io.FileIO(0, 'rb', closefd=False)
_r_raw.name = '<stdin>'
_r_sys.stdin = _r_sys.__stdin__ = _r_io.TextIOWrapper(_r_io.BufferedReader(_r_raw), encoding='utf-8')
del _r_io, _r_raw
if '/work' not in _r_sys.path:
    _r_sys.path.insert(0, '/work')
del _r_sys, _r_il
`;

/**
 * Defined once per Pyodide. `_ide_run` compiles and runs the program in a fresh namespace and
 * returns JSON: the exit code, a diagnostic for the line that failed, and the trace if asked for.
 */
const SETUP = String.raw`
import sys, builtins, traceback, json, gc, types, io
import time as _time
import _ide

class _TraceLimit(BaseException):
    pass

_ide_ns = None

def _ide_input(prompt=""):
    sys.stdout.write(str(prompt))
    sys.stdout.flush()
    line = sys.stdin.readline()
    if not line:
        raise EOFError("EOF when reading a line (there are no more lines in the Test Input)")
    if line.endswith("\n"):
        line = line[:-1]
    _ide.echo(line + "\n")
    return line

builtins.input = _ide_input

_SCALARS = (type(None), bool, int, float, complex, str, bytes)
_MAX_ITEMS = 60
_MAX_OBJECTS = 400
_MAX_STR = 200

def _short(text):
    return text if len(text) <= _MAX_STR else text[:_MAX_STR - 1] + "…"

class _Snap:
    def __init__(self, ids, keep):
        self.heap = {}
        # Object ids for the whole run (id() -> n), and the objects themselves, kept alive so no
        # id() is reused for a different object while recording.
        self.ids = ids
        self.keep = keep
        self.count = 0
    def ref(self, v):
        t = type(v)
        if t in _SCALARS:
            try:
                return {"k": "p", "t": t.__name__, "v": _short(repr(v))}
            except Exception:
                return {"k": "p", "t": t.__name__, "v": "?"}
        if isinstance(v, (types.FunctionType, types.BuiltinFunctionType, types.MethodType)):
            return {"k": "p", "t": "function", "v": "function " + getattr(v, "__name__", "?")}
        if isinstance(v, type):
            return {"k": "p", "t": "class", "v": "class " + v.__name__}
        if isinstance(v, types.ModuleType):
            return {"k": "p", "t": "module", "v": "module " + v.__name__}
        key = id(v)
        n = self.ids.get(key)
        if n is not None and n in self.heap:
            return {"k": "r", "id": n}
        if self.count >= _MAX_OBJECTS:
            return {"k": "p", "t": t.__name__, "v": "…"}
        self.count += 1
        if n is None:
            n = len(self.ids) + 1
            self.ids[key] = n
            self.keep.append(v)
        obj = {"t": t.__name__}
        self.heap[n] = obj
        try:
            if isinstance(v, (list, tuple)):
                obj["items"] = [self.ref(x) for x in v[:_MAX_ITEMS]]
                if len(v) > _MAX_ITEMS: obj["more"] = len(v) - _MAX_ITEMS
            elif isinstance(v, (set, frozenset)):
                items = list(v)
                try:
                    items.sort()
                except Exception:
                    pass
                obj["items"] = [self.ref(x) for x in items[:_MAX_ITEMS]]
                if len(items) > _MAX_ITEMS: obj["more"] = len(items) - _MAX_ITEMS
            elif isinstance(v, dict):
                pairs = list(v.items())
                obj["entries"] = [[self.ref(a), self.ref(b)] for a, b in pairs[:_MAX_ITEMS]]
                if len(pairs) > _MAX_ITEMS: obj["more"] = len(pairs) - _MAX_ITEMS
            elif isinstance(getattr(v, "__dict__", None), dict) and not isinstance(v, io.IOBase):
                attrs = [(k, x) for k, x in vars(v).items() if not k.startswith("__")]
                obj["attrs"] = [[k, self.ref(x)] for k, x in attrs[:_MAX_ITEMS]]
                if len(attrs) > _MAX_ITEMS: obj["more"] = len(attrs) - _MAX_ITEMS
            else:
                obj["items"] = [{"k": "p", "t": t.__name__, "v": _short(repr(v))}]
        except Exception:
            obj["items"] = [{"k": "p", "t": t.__name__, "v": "?"}]
        return {"k": "r", "id": n}

def _frame_vars(snap, mapping):
    out = []
    for name, value in list(mapping.items()):
        if name.startswith("__") or isinstance(value, types.ModuleType):
            continue
        out.append([name, snap.ref(value)])
    return out

class _Recorder:
    def __init__(self, max_steps, breakpoints):
        self.buf = []
        self.count = 0
        self.max = max_steps
        self.truncated = False
        self.breakpoints = set(breakpoints)
        self.started = not self.breakpoints
        self.skipped = 0
        self.off = False
        self.ids = {}
        self.keep = []
        self.last_post = _time.monotonic()
    def tracer(self, frame, event, arg):
        if self.off:
            return None
        if frame.f_code.co_filename != "main.py":
            return None
        if event == "call" and frame.f_code.co_name == "<module>":
            return self.tracer
        if event in ("call", "line", "return", "exception"):
            if not self.started:
                if frame.f_lineno not in self.breakpoints:
                    self.skipped += 1
                    return self.tracer
                self.started = True
            self.record(frame, event, arg)
        return self.tracer
    def flush(self):
        self.last_post = _time.monotonic()
        if not self.buf:
            return
        steps, self.buf = self.buf, []
        if not _ide.trace_part(json.dumps(steps)):
            # The trace's size budget is spent: the program runs on unrecorded.
            self.off = True
            sys.settrace(None)
    def record(self, frame, event, arg):
        if self.count >= self.max:
            self.truncated = True
            sys.settrace(None)
            raise _TraceLimit()
        try:
            sys.stdout.flush()
        except Exception:
            pass
        chain = []
        f = frame
        while f is not None:
            if f.f_code.co_filename == "main.py":
                chain.append(f)
            f = f.f_back
        chain.reverse()
        snap = _Snap(self.ids, self.keep)
        frames = []
        for f in chain:
            if f.f_code.co_name == "<module>":
                frames.append({"func": "Global", "vars": _frame_vars(snap, f.f_globals)})
            else:
                frames.append({"func": f.f_code.co_qualname if hasattr(f.f_code, "co_qualname") else f.f_code.co_name, "vars": _frame_vars(snap, f.f_locals)})
        if not frames or frames[0]["func"] != "Global":
            frames.insert(0, {"func": "Global", "vars": _frame_vars(snap, _ide_ns)})
        step = {"line": frame.f_lineno, "event": event, "frames": frames, "heap": snap.heap, "out": _ide.out_chars()}
        if event == "return":
            step["note"] = "returns " + _short(repr(arg)) if frame.f_code.co_name != "<module>" else "end"
        elif event == "exception":
            step["note"] = arg[0].__name__ + ": " + _short(str(arg[1]))
        self.buf.append(step)
        self.count += 1
        if len(self.buf) >= 200 or _time.monotonic() - self.last_post >= 0.1:
            self.flush()

def _user_tb(tb):
    while tb is not None and tb.tb_frame.f_code.co_filename != "main.py":
        tb = tb.tb_next
    return tb

def _last_line(tb):
    line = None
    while tb is not None:
        if tb.tb_frame.f_code.co_filename == "main.py":
            line = tb.tb_lineno
        tb = tb.tb_next
    return line

def _ide_run(code, trace, max_steps, breakpoints="[]"):
    global _ide_ns
    _ide_ns = {"__name__": "__main__", "__builtins__": builtins, "__file__": "main.py"}
    result = {"exit": 0}
    # Tracebacks quote the line that failed: tell linecache what main.py says.
    import linecache
    linecache.cache["main.py"] = (len(code), None, code.splitlines(True), "main.py")
    try:
        compiled = compile(code, "main.py", "exec")
    except SyntaxError as e:
        traceback.print_exception(type(e), e, None, file=sys.stderr)
        result["exit"] = 1
        result["diag"] = {"line": e.lineno or 1, "col": e.offset or 1, "message": type(e).__name__ + ": " + str(e.msg)}
        result["reason"] = {"kind": "compile", "errors": 1, "first": result["diag"]["message"], "line": e.lineno or 1}
        return json.dumps(result)
    recorder = _Recorder(max_steps, json.loads(breakpoints)) if trace else None
    try:
        if recorder:
            sys.settrace(recorder.tracer)
        exec(compiled, _ide_ns)
    except _TraceLimit:
        sys.settrace(None)
        sys.stdout.flush()
        print("\n[Trace stopped the program after %d steps]" % max_steps, file=sys.stderr)
        result["exit"] = 1
        result["reason"] = {"kind": "trace-limit", "steps": max_steps}
    except SystemExit as e:
        sys.settrace(None)
        code_ = e.code
        if code_ is None:
            result["exit"] = 0
        elif isinstance(code_, int):
            result["exit"] = code_
        else:
            print(code_, file=sys.stderr)
            result["exit"] = 1
        if result["exit"] != 0:
            result["reason"] = {"kind": "exit", "code": result["exit"]}
    except BaseException as e:
        sys.settrace(None)
        if type(e).__name__ == "JsException" and "Output limit" in str(e):
            raise
        try:
            sys.stdout.flush()
        except Exception:
            pass
        tb = _user_tb(e.__traceback__)
        traceback.print_exception(type(e), e, tb, file=sys.stderr)
        result["exit"] = 1
        line = _last_line(e.__traceback__)
        if line:
            result["diag"] = {"line": line, "message": type(e).__name__ + ": " + str(e)}
        result["reason"] = {"kind": "exception", "name": type(e).__name__, "message": _short(str(e))}
        if line:
            result["reason"]["line"] = line
    finally:
        sys.settrace(None)
        try:
            sys.stdout.flush()
            sys.stderr.flush()
        except Exception:
            pass
    if recorder:
        try:
            recorder.flush()
        except BaseException:
            pass
        result["trace"] = {"truncated": recorder.truncated, "skipped": recorder.skipped}
        recorder.keep = None
    if "reason" not in result and result["exit"] == 0:
        result["reason"] = {"kind": "ok"}
    return json.dumps(result)

def _ide_after():
    global _ide_ns
    # Files the program never closed are flushed when collected, as when a real Python exits.
    if _ide_ns is not None:
        _ide_ns.clear()
    _ide_ns = None
    gc.collect()
`;
