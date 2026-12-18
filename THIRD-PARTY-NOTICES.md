# Third-party notices

MultiCoder drives other people's compilers and runtimes; it implements none of them. This file says
what is redistributed (in this repository, in the built site and in the embed bundle) and under which
licence. Nothing here is copyleft in a way that reaches MultiCoder's own code. Every component allows
free redistribution as long as its notices travel with it, which is what this file is for.

## What is served to the browser

| Language | Component | Licence | Where it comes from |
|---|---|---|---|
| Python | [Pyodide](https://github.com/pyodide/pyodide) 0.29.3 (CPython 3.13 compiled to WebAssembly, standard library only) | MPL-2.0 (Pyodide); PSF-2.0 (CPython) | the `pyodide` npm package, copied into `public/runtimes/pyodide/` by `scripts/copy-runtimes.mjs` |
| Python | [Jedi](https://github.com/davidhalter/jedi) 0.19.2 and [parso](https://github.com/davidhalter/parso) 0.8.4 (autocomplete in the editor's own worker, never in a program's), Pyodide's wheels unmodified | MIT, © David Halter and others | committed in `vendor/pyodide/`, checked against `pyodide-lock.json` and copied into `public/runtimes/pyodide/` by `scripts/copy-runtimes.mjs` |
| Python | CPython 3.13's `Lib/turtle.py`, unmodified (its own licence header travels with it) | PSF-2.0 | `src/workers/python/tk/python/turtle.py`, loaded only by programs that use turtle |
| Java | TeaVM, teavm-javac, OpenJDK's `javac` and class library (details below) | Apache-2.0; GPL-2.0 with the Classpath Exception | committed in `public/runtimes/teavm/` |
| C# / VB.NET | [.NET runtime and class libraries](https://github.com/dotnet/runtime) and [Roslyn](https://github.com/dotnet/roslyn) | MIT, © .NET Foundation and Contributors | built from `runtime/` into `public/runtimes/dotnet/` by `npm run build:runtime` |
| C++ | [LLVM](https://llvm.org) Clang 8 and lld, compiled to WebAssembly | Apache-2.0 WITH LLVM-exception (and the University of Illinois/NCSA licence for LLVM 8) | `clang` and `lld`, served from a GitHub release by `functions/runtimes/wasm-clang/[name].ts` |
| C++ | [wasm-clang](https://github.com/binji/wasm-clang) by Ben Smith: `memfs`, `sysroot.tar` (wasi-libc, libc++, libc++abi) and the host glue `src/workers/cpp/wasmClang.ts` is derived from | Apache-2.0; the sysroot's libraries are MIT / Apache-2.0 WITH LLVM-exception | committed in `public/runtimes/wasm-clang/` |
| all | [CodeMirror 6](https://codemirror.net) and its language packages | MIT, © Marijn Haverbeke and others | npm |
| JavaScript | [Acorn](https://github.com/acornjs/acorn) (parsing for syntax errors and the trace) | MIT | npm |
| Java, C++ | [web-tree-sitter](https://github.com/tree-sitter/tree-sitter), [tree-sitter-java](https://github.com/tree-sitter/tree-sitter-java) and [tree-sitter-cpp](https://github.com/tree-sitter/tree-sitter-cpp) (parsing for the trace) | MIT | the npm packages, copied into `public/runtimes/tree-sitter/` by `scripts/copy-runtimes.mjs` |

.NET, Visual Basic and Microsoft are trademarks of the Microsoft group of companies; Java is a
trademark of Oracle. MultiCoder is not affiliated with or endorsed by either.

Build and test tooling (Vite, TypeScript, Vitest, Playwright, jsdom, fflate) is not served to users.

## The Java toolchain

These are the files in `public/runtimes/teavm/`, built from source for jcoder and copied from it.
They are not covered by MultiCoder's own licence.

### TeaVM

*Copyright © Alexey Andreev and contributors.*
Licensed under the **Apache License 2.0**.

* <https://teavm.org>
* <https://github.com/konsoletyper/teavm>

TeaVM is the ahead-of-time compiler that turns JVM bytecode into WebAssembly,
and it supplies the class library that student programs link against
(`runtime-classlib-teavm.bin`) and the Wasm GC loader
(`compiler.wasm-runtime.js`) that instantiates every generated program.

### teavm-javac

*Copyright © Alexey Andreev and contributors.*
Licensed under the **Apache License 2.0**.

* <https://github.com/konsoletyper/teavm-javac>
* Live demo: <https://teavm.org/playground.html>

teavm-javac is the project that compiles **javac and TeaVM themselves** to
WebAssembly, producing `compiler.wasm` and the two class-library archives.
Everything java coder does when you press Run — parse Java, report diagnostics,
emit bytecode, generate WebAssembly — happens inside that module. The
`CompilerLibrary` API java coder calls (`createCompiler`, `addSourceFile`,
`compile`, `detectMainClasses`, `generateWebAssembly`, …) is defined there.

### OpenJDK

*Copyright © Oracle and/or its affiliates, and OpenJDK contributors.*
Licensed under the **GNU General Public License, version 2, with the Classpath
Exception**.

* <https://openjdk.org>

The Java compiler inside `compiler.wasm` is OpenJDK's `javac`, compiled to
WebAssembly by teavm-javac. teavm-javac's own notice records that it includes no
OpenJDK source and modifies none: OpenJDK sources are downloaded and compiled to
bytecode during its build.

**java coder redistributes these artifacts.** `public/teavm/` is committed to this
repository so that a deployment needs no extra build step, which means the files
above travel with every clone and every deploy. The Apache-2.0 terms (TeaVM and
teavm-javac) and the GPLv2-with-Classpath-Exception terms (the OpenJDK `javac`
compiled into `compiler.wasm`) apply to them as distributed here, and this notice
is the file that accompanies them — keep it alongside any copy you make.

The artifacts are **built from teavm-javac's sources** rather than downloaded,
which is what makes the fixes listed in the README's limitations section
reachable; `public/teavm/manifest.json` records which build is in the tree.
`npm run fetch:runtime` remains available and downloads the TeaVM project's own
published build instead.

### JZlib

*Copyright © ymnk, JCraft, Inc.* Licensed under a **BSD-style licence**.

* <https://github.com/ymnk/jzlib>

Bundled inside `compiler.wasm` by teavm-javac, which uses it to read the
class-library archives.
