/**
 * Java: OpenJDK's javac and TeaVM, both WebAssembly, ported from jcoder (src/workers/java/).
 * Every run compiles with a fresh compiler session (a compiler cannot be reused after it has
 * generated WebAssembly), links with TeaVM and runs the result in this worker.
 *
 * Input comes from the Test Input through jcoder's InputBridge: its `readLine` callback simply
 * takes the next line, so nothing ever blocks. Files go through jcoder's FileBridge.
 *
 * Trace: the source is instrumented (java/javaTrace.ts, with tree-sitter's Java grammar, loaded
 * the first time Trace is on) and compiled with the recorder. If javac will not take the traced
 * source, the program runs again untraced with a note.
 */
import type { Diagnostic, RunFile, RunRequest } from '../ide/runner/protocol';
import { RESULT_MAX_FILE_BYTES, RESULT_MAX_FILES } from '../ide/runner/protocol';
import { TRACE_MAX_STEPS, type TraceStep } from '../ide/trace/format';
import { InputQueue, Output, OutputLimitError, onMessages, post } from './common';
import { bootJavaToolchain, describeError, type Toolchain } from './java/bootRuntime';
import { compileAndRun, type RunRequest as JavaRunRequest, type TraceCallbacks } from './java/javaPipeline';
import { instrumentJava, TRACE_SOURCE_PATH, traceSource, type JavaTraceParser } from './java/javaTrace';
import { setRuntimeBasePath, type CompilerDiagnostic } from './java/types';

let toolchain: Promise<Toolchain> | null = null;
let base = '';
let parser: Promise<JavaTraceParser> | null = null;

/** tree-sitter and its Java grammar, from public/runtimes/tree-sitter (scripts/copy-runtimes.mjs). */
function loadParser(): Promise<JavaTraceParser> {
  parser ??= (async () => {
    const dir = `${base}runtimes/tree-sitter/`;
    const { Parser, Language } = await import('web-tree-sitter');
    await Parser.init({ locateFile: (name: string) => dir + name });
    const p = new Parser();
    p.setLanguage(await Language.load(`${dir}tree-sitter-java.wasm`));
    return p;
  })();
  parser.catch(() => {
    parser = null;
  });
  return parser;
}

const STEPS: Record<string, string> = {
  'import the TeaVM loader': 'Loading Java…',
  'load the Java compiler': 'Loading the Java compiler…',
};

function boot(): Promise<Toolchain> {
  toolchain ??= (async () => {
    if (!supportsWasmGc()) {
      throw new Error('Java needs a browser with WebAssembly garbage collection (Chrome 119+, Firefox 120+, Safari 18.2+).');
    }
    const url = `${base}runtimes/teavm/`;
    setRuntimeBasePath(url);
    post({ type: 'status', text: 'Loading Java…' });
    return bootJavaToolchain(url, {
      verbose: false,
      onStep: (name) => post({ type: 'status', text: STEPS[name] ?? 'Loading Java…' }),
    });
  })();
  return toolchain;
}

/** WasmGC: validate a module that declares a struct type. */
function supportsWasmGc(): boolean {
  try {
    return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 95, 1, 127, 0]));
  } catch {
    return false;
  }
}

onMessages(async (m) => {
  if (m.type === 'init') {
    base = m.base;
    try {
      await boot();
      post({ type: 'ready' });
    } catch (e) {
      post({ type: 'fatal', error: describeError(e) });
    }
    return;
  }
  if (m.type === 'run') await run(m.id, m);
});

/** javac insists a public class lives in a file of its own name. */
export function javaFileName(code: string): string {
  const m = /\bpublic\s+(?:(?:final|abstract|sealed|non-sealed|strictfp)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/.exec(code);
  return `${m?.[1] ?? 'Main'}.java`;
}

async function run(id: number, req: RunRequest): Promise<void> {
  let tc: Toolchain;
  try {
    tc = await boot();
  } catch (e) {
    post({ type: 'fatal', error: describeError(e) });
    return;
  }
  const out = new Output();
  const path = `/${javaFileName(req.code)}`;
  let exitCode = 0;
  let files: RunFile[] | null = null;
  const start = new Map(req.files.map((f) => [f.name, f.data]));
  const seen = new Set<string>();
  const notes: string[] = [];
  const request: JavaRunRequest = {
    sources: [{ path, text: req.code }],
    args: [],
    mainClass: null,
    files: req.files.map((f) => ({ path: `/${f.name}`, bytes: f.data })),
  };

  // The trace: the steps the recorder sends, stamped with how much output there was by then.
  const steps: Omit<TraceStep, 'out'>[] = [];
  const outAt: number[] = [];
  let truncated = false;
  const traceCallbacks: TraceCallbacks = {
    step: (json) => {
      steps.push(JSON.parse(json) as Omit<TraceStep, 'out'>);
      outAt.push(out.chars);
    },
    limit: () => {
      truncated = true;
    },
    uncaught: (message) => {
      const last = steps[steps.length - 1];
      if (!last) return;
      steps.push({ ...last, event: 'exception', note: message });
      outAt.push(out.chars);
    },
  };
  if (req.trace) {
    try {
      post({ type: 'status', text: 'Preparing the trace…' });
      const traced = instrumentJava(req.code, await loadParser());
      if ('code' in traced) {
        request.trace = { sources: [{ path, text: traced.code }], recorder: { path: TRACE_SOURCE_PATH, text: traceSource(TRACE_MAX_STEPS) } };
      } else if (!/syntax error/.test(traced.reason)) {
        notes.push(`[${traced.reason}, so it ran without one]`);
      }
    } catch (e) {
      notes.push(`[The trace could not be prepared (${describeError(e)}), so the program ran without one]`);
    }
  }

  post({ type: 'status', text: 'Compiling…' });
  const attempt = (traced: boolean) => {
    const input = new InputQueue(req.input);
    return compileAndRun(
      tc,
      traced ? request : { ...request, trace: undefined },
      {
        trace: traced ? traceCallbacks : undefined,
        verbose: false,
        onStatus: (phase) => {
          if (phase === 'compiling') post({ type: 'status', text: 'Compiling…' });
          else if (phase === 'generating') post({ type: 'status', text: 'Building…' });
          else if (phase === 'running') post({ type: 'status', text: 'Running…' });
        },
        onDiagnostics: (diags) => reportDiagnostics(diags, path, out, seen),
        onMainClasses: () => {},
        writeStdout: (s) => out.write('out', s),
        writeStderr: (s) => out.write('err', s),
        readLine: () => {
          const line = input.line();
          if (line !== null && req.echo) out.write('echo', line + '\n');
          return line;
        },
        onFilesChanged: (changes) => {
          const now = new Map(start);
          for (const c of changes) {
            const name = c.path.replace(/^\/+/, '');
            if (c.bytes) now.set(name, c.bytes);
            else now.delete(name);
          }
          files = [...now].map(([name, data]) => ({ name, data }));
        },
        onExit: (code) => {
          exitCode = code;
        },
      },
    );
  };
  try {
    let outcome = await attempt(!!request.trace);
    if (outcome === 'trace-refused') {
      outcome = await attempt(false);
      // A program that does not compile says so itself; one that does ran without its trace.
      if (outcome === 'ran') notes.push('[Trace could not follow this program, so it ran without one]');
    }
    if (truncated) {
      exitCode = 0;
      notes.push(`[Trace stopped the program after ${TRACE_MAX_STEPS.toLocaleString()} steps]`);
    }
  } catch (e) {
    if (!(e instanceof OutputLimitError)) {
      out.write('err', `The Java toolchain failed: ${describeError(e)}\n`);
      exitCode = 1;
    }
  }
  try {
    out.flush();
  } catch {
    /* capped */
  }
  for (const s of notes) post({ type: 'info', s: `
${s}
` });
  if (steps.length) post({ type: 'trace', trace: { steps: steps.map((s, i) => ({ ...s, out: outAt[i]! })), truncated } });
  const all: RunFile[] = files ?? req.files;
  const kept = all.filter((f) => f.data.length <= RESULT_MAX_FILE_BYTES).slice(0, RESULT_MAX_FILES);
  post({ type: 'files', files: kept.map((f) => ({ name: f.name, data: f.data.slice() })), skipped: all.filter((f) => !kept.includes(f)).map((f) => f.name) });
  post({ type: 'done', id, exitCode });
}

function reportDiagnostics(diags: CompilerDiagnostic[], path: string, out: Output, seen: Set<string>) {
  const mine: Diagnostic[] = [];
  for (const d of diags) {
    if (d.file === path || d.file === path.slice(1)) {
      if (d.severity !== 'info') mine.push({ line: d.line, col: d.column, endLine: d.endLine, endCol: d.endColumn, severity: d.severity, message: d.message });
    } else if (!seen.has(d.message)) {
      seen.add(d.message);
      post({ type: 'info', s: `${d.message}
` });
    }
  }
  post({ type: 'diagnostics', items: mine });
  // The diagnostics are reported again at each stage; print each error once, as javac would.
  for (const e of mine) {
    const text = `${path.slice(1)}:${e.line}: ${e.severity}: ${e.message}
`;
    if (seen.has(text)) continue;
    seen.add(text);
    out.write('err', text);
  }
}
