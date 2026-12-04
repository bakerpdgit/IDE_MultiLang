/*
 * Copyright 2020 WebAssembly Community Group participants
 * SPDX-License-Identifier: Apache-2.0
 *
 * Derived from https://github.com/binji/wasm-clang (shared.js), by way of CppEditor. Clang 8 and
 * lld run as WASI programs over binji's `memfs` module, which holds the sysroot and every file the
 * compiler, the linker and then the student's program see.
 *
 * What differs from shared.js:
 *  - stdin is the Test Input, read a line at a time from a queue (nothing blocks);
 *  - stdout and stderr stay apart, and are decoded as UTF-8 rather than one byte per character;
 *  - no progress chatter, no colour, no canvas: an import the program needs that is not here is a
 *    stub that says what is missing;
 *  - `clock_time_get` works, so `time(0)`, `clock()` and <chrono> do;
 *  - each run gets a fresh MemFS (the sysroot tar is kept in memory and re-unpacked, a few tens of
 *    milliseconds), so files from one run can never be seen by the next;
 *  - files the program opens for writing are noticed, so they can be read back afterwards.
 */

const ESUCCESS = 0;

export class ProcExit extends Error {
  constructor(readonly code: number) {
    super(`process exited with code ${code}.`);
  }
}

class Memory {
  buffer: ArrayBuffer;
  u8: Uint8Array<ArrayBuffer>;
  u32: Uint32Array;
  constructor(readonly memory: WebAssembly.Memory) {
    this.buffer = memory.buffer;
    this.u8 = new Uint8Array(this.buffer);
    this.u32 = new Uint32Array(this.buffer);
  }
  check(): void {
    if (this.buffer.byteLength === 0 || this.buffer !== this.memory.buffer) {
      this.buffer = this.memory.buffer;
      this.u8 = new Uint8Array(this.buffer);
      this.u32 = new Uint32Array(this.buffer);
    }
  }
  read32(o: number): number {
    return this.u32[o >> 2];
  }
  write32(o: number, v: number): void {
    this.u32[o >> 2] = v;
  }
  write64(o: number, lo: number, hi = 0): void {
    this.write32(o, lo);
    this.write32(o + 4, hi);
  }
  bytes(o: number, len: number): Uint8Array<ArrayBuffer> {
    return this.u8.subarray(o, o + len);
  }
  /** A NUL-terminated or length-limited Latin-1 string (paths, argv). */
  readStr(o: number, len = -1): string {
    let s = '';
    const end = len === -1 ? this.u8.length : o + len;
    for (let i = o; i < end && this.u8[i] !== 0; ++i) s += String.fromCharCode(this.u8[i]);
    return s;
  }
  write(o: number, data: Uint8Array | string): number {
    const bytes = typeof data === 'string' ? Uint8Array.from(data, (c) => c.charCodeAt(0)) : data;
    this.u8.set(bytes, o);
    return bytes.length;
  }
  writeStr(o: number, s: string): number {
    o += this.write(o, s);
    this.u8[o] = 0;
    return s.length + 1;
  }
}

export interface Io {
  /** fd 1 or 2, already decoded. */
  write(fd: number, text: string): void;
  /** The next chunk of stdin (at most `max` bytes), or an empty array at end of input. */
  read(max: number): Uint8Array;
}

interface MemFsExports {
  memory: WebAssembly.Memory;
  init(): void;
  GetPathBuf(): number;
  AddDirectoryNode(len: number): number;
  AddFileNode(len: number, size: number): number;
  FindNode(len: number): number;
  GetFileNodeAddress(inode: number): number;
  GetFileNodeSize(inode: number): number;
  [name: string]: unknown;
}

export class MemFS {
  exports!: MemFsExports;
  mem!: Memory;
  hostMem: Memory | null = null;
  private decoders = [new TextDecoder(), new TextDecoder(), new TextDecoder()];

  private constructor(private io: Io) {}

  static async create(module: WebAssembly.Module, io: Io): Promise<MemFS> {
    const fs = new MemFS(io);
    const env = {
      abort: () => {
        throw new Error('memfs abort');
      },
      host_write: fs.host_write.bind(fs),
      host_read: fs.host_read.bind(fs),
      memfs_log: (buf: number, len: number) => {
        fs.mem.check();
        console.log(fs.mem.readStr(buf, len));
      },
      copy_in: fs.copy_in.bind(fs),
      copy_out: fs.copy_out.bind(fs),
    };
    const instance = await WebAssembly.instantiate(module, { env });
    fs.exports = instance.exports as unknown as MemFsExports;
    fs.mem = new Memory(fs.exports.memory);
    fs.exports.init();
    return fs;
  }

  setIo(io: Io): void {
    this.io = io;
    this.decoders = [new TextDecoder(), new TextDecoder(), new TextDecoder()];
  }

  private setPath(path: string): void {
    this.mem.check();
    this.mem.write(this.exports.GetPathBuf(), path);
  }

  addDirectory(path: string): void {
    this.setPath(path);
    this.exports.AddDirectoryNode(path.length);
  }

  addFile(path: string, contents: Uint8Array): void {
    this.setPath(path);
    const inode = this.exports.AddFileNode(path.length, contents.length);
    const addr = this.exports.GetFileNodeAddress(inode);
    this.mem.check();
    this.mem.write(addr, contents);
  }

  /** A file's size in bytes, or null when there is no such file. */
  fileSize(path: string): number | null {
    this.setPath(path);
    const inode = this.exports.FindNode(path.length);
    return inode ? this.exports.GetFileNodeSize(inode) : null;
  }

  /** A copy of a file's bytes, or null when there is no such file. */
  readFile(path: string): Uint8Array<ArrayBuffer> | null {
    this.setPath(path);
    const inode = this.exports.FindNode(path.length);
    if (!inode) return null;
    const addr = this.exports.GetFileNodeAddress(inode);
    const size = this.exports.GetFileNodeSize(inode);
    this.mem.check();
    return this.mem.bytes(addr, size).slice();
  }

  flush(): void {
    for (const fd of [1, 2]) {
      const rest = this.decoders[fd].decode();
      if (rest) this.io.write(fd, rest);
    }
  }

  host_write(fd: number, iovs: number, iovsLen: number, nwrittenOut: number): number {
    const mem = this.hostMem!;
    mem.check();
    let size = 0;
    let text = '';
    const dec = this.decoders[fd === 2 ? 2 : 1];
    for (let i = 0; i < iovsLen; ++i) {
      const buf = mem.read32(iovs);
      const len = mem.read32(iovs + 4);
      iovs += 8;
      text += dec.decode(mem.bytes(buf, len), { stream: true });
      size += len;
    }
    mem.write32(nwrittenOut, size);
    if (text) this.io.write(fd === 2 ? 2 : 1, text);
    return ESUCCESS;
  }

  host_read(fd: number, iovs: number, iovsLen: number, nread: number): number {
    const mem = this.hostMem!;
    mem.check();
    if (fd !== 0 || iovsLen === 0) {
      mem.write32(nread, 0);
      return ESUCCESS;
    }
    const buf = mem.read32(iovs);
    const len = mem.read32(iovs + 4);
    const chunk = this.io.read(len);
    mem.check();
    mem.write(buf, chunk);
    mem.write32(nread, chunk.length);
    return ESUCCESS;
  }

  copy_out(clangDst: number, memfsSrc: number, size: number): void {
    const host = this.hostMem!;
    host.check();
    this.mem.check();
    host.u8.set(this.mem.bytes(memfsSrc, size), clangDst);
  }

  copy_in(memfsDst: number, clangSrc: number, size: number): void {
    const host = this.hostMem!;
    host.check();
    this.mem.check();
    this.mem.u8.set(host.bytes(clangSrc, size), memfsDst);
  }
}

const O_CREAT = 1;
const O_TRUNC = 8;
const RIGHT_FD_WRITE = 1n << 6n;
const FDFLAG_APPEND = 1;
// wasi_unstable (this sysroot's ABI) orders whence CUR=0, END=1, SET=2; preview1 later changed it.
const WHENCE_END = 1;

/** One WASI program (clang, lld, or the student's) run over a MemFS. */
class App {
  private mem!: Memory;
  private exports!: WebAssembly.Exports;
  private argv: string[];
  private environ: Record<string, string> = { USER: 'student', HOME: '/' };

  constructor(
    private memfs: MemFS,
    argv: string[],
    private onWriteOpen: (path: string) => void,
  ) {
    this.argv = argv;
  }

  async run(module: WebAssembly.Module): Promise<number> {
    const fsExports = this.memfs.exports as Record<string, unknown>;
    const self = this;
    const wasi: Record<string, unknown> = {
      ...fsExports,
      proc_exit: (code: number) => {
        throw new ProcExit(code);
      },
      environ_sizes_get: this.environ_sizes_get.bind(this),
      environ_get: this.environ_get.bind(this),
      args_sizes_get: this.args_sizes_get.bind(this),
      args_get: this.args_get.bind(this),
      random_get: (buf: number, len: number) => {
        self.mem.check();
        crypto.getRandomValues(self.mem.bytes(buf, len));
        return ESUCCESS;
      },
      clock_time_get: (id: number, _precision: bigint, out: number) => {
        self.mem.check();
        const ns = id === 0 ? BigInt(Date.now()) * 1_000_000n : BigInt(Math.round(performance.now() * 1e6));
        self.mem.write64(out, Number(ns & 0xffffffffn), Number(ns >> 32n));
        return ESUCCESS;
      },
      clock_res_get: (_id: number, out: number) => {
        self.mem.check();
        self.mem.write64(out, 1000);
        return ESUCCESS;
      },
      sched_yield: () => ESUCCESS,
    };
    Object.assign(wasi, this.fileCalls(fsExports));
    const env: Record<string, unknown> = {};
    const imports: WebAssembly.Imports = { wasi_unstable: wasi as WebAssembly.ModuleImports, wasi_snapshot_preview1: wasi as WebAssembly.ModuleImports, env: env as WebAssembly.ModuleImports };
    // Anything else the program imports (a library this toolchain lacks) fails only if it is called.
    for (const imp of WebAssembly.Module.imports(module)) {
      const ns = (imports[imp.module] ??= {}) as Record<string, unknown>;
      if (imp.kind === 'function' && !(imp.name in ns)) {
        ns[imp.name] = () => {
          throw new Error(`${imp.name} is not available in this browser toolchain`);
        };
      }
    }
    const instance = await WebAssembly.instantiate(module, imports);
    this.exports = instance.exports;
    this.mem = new Memory(instance.exports.memory as WebAssembly.Memory);
    this.memfs.hostMem = this.mem;
    try {
      (this.exports._start as () => void)();
      return 0;
    } catch (e) {
      if (e instanceof ProcExit) return e.code;
      throw e;
    } finally {
      this.memfs.flush();
    }
  }

  /**
   * memfs's file calls, wrapped. memfs's own fd_read ignores the file's size: it always fills the
   * whole buffer, from whatever memory follows the file, and so never reports end of file. A
   * `while (getline(in, line))` over a data file then reads memfs's internals until the output cap.
   * The wrappers remember each open file's path and position and report no more than is left.
   * They also notice files opened for writing, so they can be read back after the run.
   */
  private fileCalls(fs: Record<string, unknown>): Record<string, unknown> {
    type Fn = (...a: (number | bigint)[]) => number;
    const open = fs.path_open as Fn;
    const read = fs.fd_read as Fn;
    const pread = fs.fd_pread as Fn;
    const seek = fs.fd_seek as Fn;
    const write = fs.fd_write as Fn;
    const close = fs.fd_close as Fn;
    const files = new Map<number, { path: string; pos: number; append: boolean }>();
    const left = (fd: number, from: number) => {
      const size = this.memfs.fileSize(files.get(fd)!.path);
      return size === null ? Infinity : Math.max(0, size - from);
    };
    return {
      path_open: (dirfd: number, dirflags: number, pathPtr: number, pathLen: number, oflags: number, rightsBase: bigint, rightsInh: bigint, fdflags: number, fdOut: number) => {
        // memfs traps on the append flag, so it is kept here and done in fd_write instead.
        const append = (fdflags & FDFLAG_APPEND) !== 0;
        const result = open(dirfd, dirflags, pathPtr, pathLen, oflags, rightsBase, rightsInh, fdflags & ~FDFLAG_APPEND, fdOut);
        if (result !== ESUCCESS) return result;
        this.mem.check();
        const path = this.mem.readStr(pathPtr, pathLen);
        const fd = this.mem.read32(fdOut);
        if (this.memfs.fileSize(path) !== null) files.set(fd, { path, pos: 0, append });
        if ((oflags & (O_CREAT | O_TRUNC)) !== 0 || (BigInt(rightsBase) & RIGHT_FD_WRITE) !== 0n) this.onWriteOpen(path);
        return result;
      },
      fd_read: (fd: number, iovs: number, iovsLen: number, nread: number) => {
        const result = read(fd, iovs, iovsLen, nread);
        const file = files.get(fd);
        if (result !== ESUCCESS || !file) return result;
        this.mem.check();
        const n = Math.min(this.mem.read32(nread), left(fd, file.pos));
        this.mem.write32(nread, n);
        file.pos += n;
        return result;
      },
      fd_pread: (fd: number, iovs: number, iovsLen: number, offset: bigint, nread: number) => {
        const result = pread(fd, iovs, iovsLen, offset, nread);
        if (result !== ESUCCESS || !files.has(fd)) return result;
        this.mem.check();
        this.mem.write32(nread, Math.min(this.mem.read32(nread), left(fd, Number(offset))));
        return result;
      },
      fd_seek: (fd: number, offset: bigint, whence: number, out: number) => {
        const result = seek(fd, offset, whence, out);
        const file = files.get(fd);
        if (result === ESUCCESS && file) {
          this.mem.check();
          file.pos = this.mem.read32(out);
        }
        return result;
      },
      fd_write: (fd: number, iovs: number, iovsLen: number, nwritten: number) => {
        const file = files.get(fd);
        if (file?.append && iovsLen > 0) {
          // Seek to the end first. fd_seek reports the new offset (8 bytes) into the program's
          // memory; the first iovec is 8 bytes we can borrow and put back.
          this.mem.check();
          const saved = this.mem.bytes(iovs, 8).slice();
          if (seek(fd, 0n, WHENCE_END, iovs) === ESUCCESS) {
            this.mem.check();
            file.pos = this.mem.read32(iovs);
          }
          this.mem.check();
          this.mem.u8.set(saved, iovs);
        }
        const result = write(fd, iovs, iovsLen, nwritten);
        if (result === ESUCCESS && file) {
          this.mem.check();
          file.pos += this.mem.read32(nwritten);
        }
        return result;
      },
      fd_close: (fd: number) => {
        files.delete(fd);
        return close(fd);
      },
    };
  }

  private environ_sizes_get(countOut: number, sizeOut: number): number {
    this.mem.check();
    let size = 0;
    const names = Object.keys(this.environ);
    for (const n of names) size += n.length + this.environ[n].length + 2;
    this.mem.write64(countOut, names.length);
    this.mem.write64(sizeOut, size);
    return ESUCCESS;
  }

  private environ_get(ptrs: number, buf: number): number {
    this.mem.check();
    for (const n of Object.keys(this.environ)) {
      this.mem.write32(ptrs, buf);
      ptrs += 4;
      buf += this.mem.writeStr(buf, `${n}=${this.environ[n]}`);
    }
    this.mem.write32(ptrs, 0);
    return ESUCCESS;
  }

  private args_sizes_get(argcOut: number, sizeOut: number): number {
    this.mem.check();
    this.mem.write64(argcOut, this.argv.length);
    this.mem.write64(sizeOut, this.argv.reduce((s, a) => s + a.length + 1, 0));
    return ESUCCESS;
  }

  private args_get(ptrs: number, buf: number): number {
    this.mem.check();
    for (const a of this.argv) {
      this.mem.write32(ptrs, buf);
      ptrs += 4;
      buf += this.mem.writeStr(buf, a);
    }
    this.mem.write32(ptrs, 0);
    return ESUCCESS;
  }
}

/** Unpacks a ustar archive into a MemFS. */
function untar(buffer: Uint8Array, fs: MemFS): void {
  let offset = 0;
  const str = (len: number) => {
    let s = '';
    for (let i = offset; i < offset + len && buffer[i] !== 0; ++i) s += String.fromCharCode(buffer[i]);
    offset += len;
    return s;
  };
  const align = () => {
    offset = (offset + 511) & ~511;
  };
  while (offset + 512 <= buffer.length) {
    const start = offset;
    const filename = str(100);
    offset = start + 124;
    const size = parseInt(str(12), 8);
    offset = start + 156;
    const type = str(1);
    offset = start + 257;
    if (str(8) !== 'ustar  ') return;
    offset = start + 512;
    if (type === '0') {
      fs.addFile(filename, buffer.subarray(offset, offset + size));
      offset += size;
      align();
    } else if (type === '5') {
      fs.addDirectory(filename);
    }
  }
}

export interface Toolchain {
  memfs: WebAssembly.Module;
  clang: WebAssembly.Module;
  lld: WebAssembly.Module;
  sysroot: Uint8Array;
}

const CLANG_ARGS = [
  '-disable-free',
  '-isysroot', '/',
  '-internal-isystem', '/include/c++/v1',
  '-internal-isystem', '/include',
  '-internal-isystem', '/lib/clang/8.0.1/include',
  '-ferror-limit', '19',
  '-fmessage-length', '0',
  '-std=c++17',
];

export interface BuildResult {
  ok: boolean;
  /** What clang and lld printed. */
  log: string;
  program?: WebAssembly.Module;
}

export class Session {
  readonly writes = new Set<string>();
  private log = '';
  private constructor(
    private tc: Toolchain,
    readonly fs: MemFS,
  ) {}

  static async create(tc: Toolchain): Promise<Session> {
    let session: Session | null = null;
    const fs = await MemFS.create(tc.memfs, {
      write: (_fd, text) => {
        if (session) session.log += text;
      },
      read: () => new Uint8Array(0),
    });
    untar(tc.sysroot, fs);
    session = new Session(tc, fs);
    return session;
  }

  /** Compiles and links `source`; the program is returned rather than run. */
  async build(fileName: string, source: string): Promise<BuildResult> {
    this.fs.addFile(fileName, new TextEncoder().encode(source));
    this.log = '';
    const ignore = () => {};
    const cc = await new App(this.fs, ['clang', '-cc1', '-emit-obj', ...CLANG_ARGS, '-O2', '-o', 'main.o', '-x', 'c++', fileName], ignore).run(this.tc.clang);
    if (cc !== 0) return { ok: false, log: this.log };
    const ld = await new App(
      this.fs,
      ['wasm-ld', '--no-threads', '--export-dynamic', '-z', `stack-size=${4 * 1024 * 1024}`, '-Llib/wasm32-wasi', 'lib/wasm32-wasi/crt1.o', 'main.o', '-lc', '-lc++', '-lc++abi', '-o', 'main.wasm'],
      ignore,
    ).run(this.tc.lld);
    if (ld !== 0) return { ok: false, log: this.log };
    const bytes = this.fs.readFile('main.wasm');
    if (!bytes) return { ok: false, log: this.log + 'The linker produced no program.\n' };
    return { ok: true, log: this.log, program: await WebAssembly.compile(bytes) };
  }

  /** Runs a built program; returns its exit code. Paths it opened for writing land in `writes`. */
  async run(program: WebAssembly.Module, io: Io): Promise<number> {
    this.fs.setIo(io);
    return new App(this.fs, ['main'], (p) => this.writes.add(p)).run(program);
  }
}
