/**
 * C++: Clang 8 and lld compiled to WebAssembly (binji's wasm-clang, via CppEditor), see
 * cpp/wasmClang.ts. clang and lld are compiled once per worker and kept; each run gets a fresh
 * in-memory filesystem holding the sysroot, the student's data files and main.cpp.
 *
 * Toolchain files live in runtimes/wasm-clang/: memfs and sysroot.tar are small and served as they
 * are; clang (30 MB) and lld (19 MB) are too big for Cloudflare Pages, so in production a Pages
 * Function (functions/runtimes/wasm-clang/[name].ts) streams them from a GitHub release.
 */
import type { RunFile, RunRequest } from '../ide/runner/protocol';
import { RESULT_MAX_FILE_BYTES, RESULT_MAX_FILES } from '../ide/runner/protocol';
import { InputQueue, Output, OutputLimitError, onMessages, post } from './common';
import { parseClangLog } from './cpp/diagnostics';
import { Session, type Toolchain } from './cpp/wasmClang';

let base = '';
let toolchain: Promise<Toolchain> | null = null;

async function fetchOk(url: string): Promise<Response> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${r.statusText} fetching ${url}`);
  return r;
}

async function compileModule(url: string): Promise<WebAssembly.Module> {
  const r = await fetchOk(url);
  if (r.headers.get('Content-Type')?.startsWith('application/wasm')) return WebAssembly.compileStreaming(r);
  return WebAssembly.compile(await r.arrayBuffer());
}

function boot(): Promise<Toolchain> {
  toolchain ??= (async () => {
    const dir = `${base}runtimes/wasm-clang/`;
    post({ type: 'status', text: 'Loading the C++ compiler…' });
    const [memfs, sysroot, clang, lld] = await Promise.all([
      compileModule(`${dir}memfs`),
      fetchOk(`${dir}sysroot.tar`).then(async (r) => new Uint8Array(await r.arrayBuffer())),
      compileModule(`${dir}clang`),
      compileModule(`${dir}lld`),
    ]);
    return { memfs, sysroot, clang, lld };
  })();
  toolchain.catch(() => {
    toolchain = null;
  });
  return toolchain;
}

onMessages(async (m) => {
  if (m.type === 'init') {
    base = m.base;
    try {
      await boot();
      post({ type: 'ready' });
    } catch (e) {
      post({ type: 'fatal', error: `The C++ compiler could not be loaded: ${(e as Error).message}` });
    }
    return;
  }
  if (m.type === 'run') await run(m.id, m);
});

const FILE = 'main.cpp';

/** Bytes for stdin: whole lines from the Test Input, echoed as each is first read. */
class Stdin {
  private pending = new Uint8Array(0);
  constructor(
    private input: InputQueue,
    private onLine: (line: string) => void,
  ) {}
  read(max: number): Uint8Array {
    if (this.pending.length === 0) {
      const line = this.input.line();
      if (line === null) return new Uint8Array(0);
      this.onLine(line);
      this.pending = new TextEncoder().encode(line + '\n');
    }
    const chunk = this.pending.subarray(0, max);
    this.pending = this.pending.subarray(chunk.length);
    return chunk;
  }
}

/** A trap inside the student's program, in words. */
function describeTrap(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/out of bounds/i.test(msg)) return `The program crashed: it read or wrote memory outside what it owns (${msg}). Check array indexes and pointers.`;
  if (/divide by zero|integer overflow/i.test(msg)) return `The program crashed: ${msg}.`;
  if (/unreachable/i.test(msg)) return 'The program stopped at an unreachable point (often a failed assertion, abort(), or a function that did not return a value).';
  if (/call stack|recursion/i.test(msg)) return 'The program ran out of stack: probably a recursion that never ends.';
  return `The program crashed: ${msg}`;
}

async function run(id: number, req: RunRequest): Promise<void> {
  let tc: Toolchain;
  try {
    tc = await boot();
  } catch (e) {
    post({ type: 'fatal', error: `The C++ compiler could not be loaded: ${(e as Error).message}` });
    return;
  }
  const out = new Output();
  let exitCode = 0;
  let files: RunFile[] = req.files;
  try {
    const session = await Session.create(tc);
    for (const f of req.files) session.fs.addFile(f.name, f.data);
    post({ type: 'status', text: 'Compiling…' });
    const built = await session.build(FILE, req.code);
    const diags = parseClangLog(built.log);
    post({ type: 'diagnostics', items: diags });
    if (!built.ok || !built.program) {
      out.write('err', built.log || 'The program could not be built.\n');
      exitCode = 1;
    } else {
      if (diags.some((d) => d.severity === 'warning')) post({ type: 'info', s: built.log });
      post({ type: 'status', text: 'Running…' });
      const stdin = new Stdin(new InputQueue(req.input), (line) => {
        if (req.echo) out.write('echo', line + '\n');
      });
      try {
        exitCode = await session.run(built.program, {
          write: (fd, text) => out.write(fd === 2 ? 'err' : 'out', text),
          read: (max) => stdin.read(max),
        });
      } catch (e) {
        if (e instanceof OutputLimitError) throw e;
        out.write('err', describeTrap(e) + '\n');
        exitCode = 134;
      }
      const names = new Set(req.files.map((f) => f.name));
      for (const p of session.writes) names.add(p.replace(/^(\.\/|\/)+/, ''));
      files = [];
      for (const name of names) {
        const data = session.fs.readFile(name);
        if (data) files.push({ name, data });
      }
    }
  } catch (e) {
    if (!(e instanceof OutputLimitError)) {
      out.write('err', `The C++ toolchain failed: ${(e as Error).message}\n`);
      exitCode = 1;
    }
  }
  try {
    out.flush();
  } catch {
    /* capped */
  }
  const kept = files.filter((f) => f.data.length <= RESULT_MAX_FILE_BYTES).slice(0, RESULT_MAX_FILES);
  post({ type: 'files', files: kept.map((f) => ({ name: f.name, data: f.data.slice() })), skipped: files.filter((f) => !kept.includes(f)).map((f) => f.name) });
  post({ type: 'done', id, exitCode });
}
