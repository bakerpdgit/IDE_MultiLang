/**
 * C# and VB.NET: Roslyn running inside the .NET WebAssembly runtime, ported from dotnetcoder
 * (src/workers/dotnet/, built from runtime/ by `npm run build:runtime` into public/runtimes/dotnet).
 *
 * One runtime serves every run: Roslyn compiles to an in-memory assembly and the runner invokes its
 * entry point. Console.ReadLine() takes the next line of the Test Input, so nothing ever blocks;
 * an endless loop is ended by the host terminating this worker.
 *
 * Files are mounted at `/` (the runtime's working directory) so "data.txt" and "/data.txt" are the
 * same file; see dotnet/memfsBridge.ts.
 */
import type { CompleteAsk, Diagnostic, EndReason, RunFile, RunRequest } from '../ide/runner/protocol';
import { RESULT_MAX_FILE_BYTES, RESULT_MAX_FILES } from '../ide/runner/protocol';
import type { TraceStep } from '../ide/trace/format';
import { InputQueue, Output, OutputLimitError, onMessages, post } from './common';
import { TraceSink } from './traceSink';
import { bootDotnetRuntime, describeError, type BootedRuntime } from './dotnet/bootRuntime';
import { prepareDotnetWorkerEnvironment, type DotnetWorkerScope } from './dotnet/workerEnvironment';
import { clearMount, mountFiles, walkMount } from './dotnet/memfsBridge';

// The runtime classifies its environment while dotnet.js is evaluated; see workerEnvironment.ts.
prepareDotnetWorkerEnvironment(self as unknown as DotnetWorkerScope);

/** The run in progress: where the runtime's console callbacks go. */
let current: { out: Output; input: InputQueue; echo: boolean; sink: TraceSink | null } | null = null;
let booted: Promise<BootedRuntime> | null = null;

const STEPS: Record<string, string> = {
  'import dotnet.js': 'Loading .NET…',
  'dotnet.create()': 'Starting .NET…',
  'load reference assemblies': 'Loading the .NET libraries…',
  'warm up the compiler': 'Warming up the compiler…',
};

function boot(base: string): Promise<BootedRuntime> {
  booted ??= bootDotnetRuntime(`${base}runtimes/dotnet/`, {
    verbose: false,
    onStep: (name) => {
      const text = STEPS[name];
      if (text) post({ type: 'status', text });
    },
    writeStdout: (s) => current?.out.write('out', s),
    writeStderr: (s) => current?.out.write('err', s),
    readLine: () => {
      if (!current) return null;
      const line = current.input.line();
      if (line !== null && current.echo) current.out.write('echo', line + '\n');
      return line;
    },
    outChars: () => current?.out.chars ?? 0,
    traceSteps: (json) => {
      const sink = current?.sink;
      if (!sink) return false;
      for (const step of JSON.parse(json) as TraceStep[]) if (!sink.add(step)) return false;
      return true;
    },
    onReferenceProgress: (loaded, total) => post({ type: 'status', text: `Loading the .NET libraries… ${loaded}/${total}` }),
  });
  return booted;
}

let base = '';

onMessages(async (m) => {
  if (m.type === 'init') {
    base = m.base;
    try {
      await boot(base);
      post({ type: 'ready' });
    } catch (e) {
      post({ type: 'fatal', error: describeError(e) });
    }
    return;
  }
  if (m.type === 'run') await run(m.id, m);
  if (m.type === 'complete') {
    // Newest first: an older question still waiting is answered with nothing.
    if (asked) post({ type: 'completion', id: asked.id, result: null });
    asked = m;
    if (!answering) void answerAsks();
  }
});

/** The editor's latest question (src/ide/complete/dotnet.ts), and whether one is being worked out. */
let asked: ({ id: number } & CompleteAsk) | null = null;
let answering = false;

async function answerAsks(): Promise<void> {
  answering = true;
  try {
    const rt = await boot(base);
    while (asked) {
      const q = asked;
      asked = null;
      const lang = q.lang === 'vb' ? 'vb' : 'csharp';
      let result: string | null = null;
      try {
        const json = q.name !== undefined ? rt.runner.Describe?.(lang, q.code, q.pos, q.name) : rt.runner.Complete?.(lang, q.code, q.pos);
        result = json && json !== 'null' ? json : null;
      } catch {
        result = null;
      }
      post({ type: 'completion', id: q.id, result });
      // Let a newer question (or a run) arrive between answers.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } catch {
    if (asked) post({ type: 'completion', id: asked.id, result: null });
    asked = null;
  } finally {
    answering = false;
  }
}

interface CompileResult {
  success: boolean;
  diagnostics: { id: string; severity: string; message: string; file: string | null; line: number; column: number; endLine: number; endColumn: number }[];
}

async function run(id: number, req: RunRequest): Promise<void> {
  let rt: BootedRuntime;
  try {
    rt = await boot(base);
  } catch (e) {
    post({ type: 'fatal', error: describeError(e) });
    return;
  }
  const lang = req.lang === 'vb' ? 'vb' : 'csharp';
  const fileName = lang === 'vb' ? 'Program.vb' : 'Program.cs';
  const out = new Output();
  const sink = req.trace ? new TraceSink(post) : null;
  current = { out, input: new InputQueue(req.input), echo: req.echo, sink };
  let exitCode = 0;
  let files: RunFile[] = req.files;
  let traceEnd: { truncated: boolean; skipped?: number } | undefined;
  let reason: EndReason | undefined;
  const notes: string[] = [];

  try {
    post({ type: 'status', text: 'Compiling…' });
    rt.runner.SetTrace(req.trace ? req.traceMaxSteps : 0, JSON.stringify(req.breakpoints));
    const compiled = JSON.parse(rt.runner.Compile(lang, JSON.stringify([{ path: `/${fileName}`, text: req.code }]))) as CompileResult;
    const mine: Diagnostic[] = [];
    for (const d of compiled.diagnostics) {
      if (d.severity !== 'error' && d.severity !== 'warning') continue;
      if (d.file && d.file.replace(/^\/+/, '') !== fileName) continue;
      mine.push({ line: d.line, col: d.column, endLine: d.endLine, endCol: d.endColumn, severity: d.severity, message: `${d.id}: ${d.message}` });
    }
    post({ type: 'diagnostics', items: mine });
    if (!compiled.success) {
      for (const d of mine.filter((x) => x.severity === 'error')) out.write('err', `${fileName}(${d.line},${d.col}): error ${d.message}\n`);
      if (!mine.some((x) => x.severity === 'error')) {
        for (const d of compiled.diagnostics.filter((x) => x.severity === 'error')) out.write('err', `error ${d.id}: ${d.message}\n`);
      }
      exitCode = 1;
      const errors = mine.filter((x) => x.severity === 'error');
      reason = { kind: 'compile', errors: Math.max(1, errors.length), first: errors[0]?.message, line: errors[0]?.line };
    } else {
      const fs = rt.fs;
      if (fs) {
        clearMount(fs, rt.reservedRootNames);
        const mounted = mountFiles(fs, req.files.map((f) => ({ path: `/${f.name}`, content: f.data.slice().buffer as ArrayBuffer })), [], rt.reservedRootNames);
        if (mounted.skipped.length) post({ type: 'info', s: `These files share a name with a .NET folder and were not given to the program: ${mounted.skipped.join(', ')}\n` });
      }
      post({ type: 'status', text: 'Running…' });
      const result = JSON.parse(rt.runner.Run('[]')) as { exitCode: number; error?: string | null; trace?: { truncated: boolean; skipped?: number }; traceNote?: string; traceStopped?: boolean };
      exitCode = result.exitCode;
      traceEnd = result.trace;
      if (result.traceStopped) {
        reason = { kind: 'trace-limit', steps: req.traceMaxSteps };
        notes.push(`
[Trace stopped the program after ${req.traceMaxSteps.toLocaleString()} steps]
`);
      } else if (result.error) {
        const m = /^Unhandled exception: ([\w.`]+): ?([^\n]*)/.exec(result.error);
        const at = /:line (\d+)/.exec(result.error);
        if (m) reason = { kind: 'exception', name: m[1]!.split('.').pop()!, message: m[2], line: at ? Number(at[1]) : undefined };
      }
      if (result.traceNote) notes.push(`
[${result.traceNote}]
`);
      if (result.error) out.write('err', result.error.endsWith('\n') ? result.error : result.error + '\n');
      if (fs) {
        const after = walkMount(fs, rt.reservedRootNames);
        files = [...after.files].map(([path, data]) => ({ name: path.replace(/^\/+/, ''), data }));
      }
    }
  } catch (e) {
    if (!(e instanceof OutputLimitError)) {
      out.write('err', `The .NET runtime failed: ${describeError(e)}\n`);
      exitCode = 1;
    }
  } finally {
    current = null;
  }
  try {
    out.flush();
  } catch {
    /* capped */
  }
  for (const s of notes) post({ type: 'info', s });
  if (sink) {
    sink.skipped = traceEnd?.skipped ?? 0;
    sink.end(!!traceEnd?.truncated);
  }
  const kept = files.filter((f) => f.data.length <= RESULT_MAX_FILE_BYTES).slice(0, RESULT_MAX_FILES);
  post({ type: 'files', files: kept.map((f) => ({ name: f.name, data: f.data.slice() })), skipped: files.filter((f) => !kept.includes(f)).map((f) => f.name) });
  reason ??= exitCode === 0 ? { kind: 'ok' } : { kind: 'exit', code: exitCode };
  post({ type: 'done', id, exitCode, reason });
}
