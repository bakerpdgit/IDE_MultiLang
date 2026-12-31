# CLAUDE.md

MultiCoder: a lightweight browser IDE for Python, JavaScript, Java, C++, C# and VB.NET. Everything
compiles and runs client-side, in one Web Worker per language family. It is both a standalone site and
a drop-in bundle (`mountIDE`) meant to replace the editor on the Cuttle competition site.

## Commands

```
npm run dev          # Vite on :3000 (predev copies runtimes into public/runtimes/)
npm run build        # typecheck, site → dist/, embed → dist-embed/, then scripts/pack-embed.mjs
npm test             # vitest (pure logic, injected-Java checks, JS and Java trace instrumentation)
npm run test:e2e     # Playwright against the dev server; embed.spec needs `npm run build` first
npm run build:runtime        # rebuild public/runtimes/dotnet from runtime/ (needs .NET SDK + wasm-tools)
npm run build:runtime:win    # the same in PowerShell
npm run test:runtime         # the C#/VB compiler core on desktop .NET, fast
```

When driving the app in a browser, capture console errors and page errors, not just screenshots.
Set editor text through `window.multicoder.setCode` (the site exposes the handle), never by typing:
CodeMirror closes brackets as you type.

## Layout

- `src/ide/`: the embeddable component, no site code. `index.ts` (`mountIDE`, the `Ide` class and its
  handle), `languages.ts` (registry and worker URLs), `runner/` (protocol and `RunnerHost`), `files.ts` and
  `filesPanel.ts` (data files), `storage.ts` (IndexedDB), `trace/` (format, JS instrumenter, viewer),
  `history/` (recent programs), `editor.ts` (CodeMirror 6), `ide.css` (everything scoped under `.mlide`), `tk/` (the Window pane
  and the tkinter renderer, styled by `tk.css` under `.tkx-`).
- `src/workers/`: one module worker per family: `python`, `js`, `java`, `dotnet` (C# and VB), `cpp`.
  `python/tk/` holds tkinter and turtle for the Python worker.
  `common.ts` has the shared `Output` (batched, capped) and `InputQueue`.
- `src/site/`: the standalone site's header, theme, and the Help page (`help.html` is static HTML).
  `share/` is the Share pop-up and opening share links (see *Sharing*).
- `runtime/`: the C# runner for .NET (Roslyn host), ported from dotnetcoder.
- `functions/runtimes/wasm-clang/[name].ts`: Cloudflare Pages Function serving clang and lld.
- `functions/api/drive/[id].ts`: Pages Function fetching one public Google Drive file by id.

## Runtimes: where each comes from

| Folder under `public/runtimes/` | In git? | Produced by |
|---|---|---|
| `pyodide/` | no | `scripts/copy-runtimes.mjs`, from the pinned `pyodide` npm package |
| `teavm/` | yes (~7 MB) | copied from jcoder, which builds it from source (strict mode, fixes javac's annotations) |
| `dotnet/` | no (~50 MB) | `npm run build:runtime` |
| `tree-sitter/` | no | `copy-runtimes.mjs`, from the `web-tree-sitter`, `tree-sitter-java` and `tree-sitter-cpp` npm packages (the Java and C++ traces) |
| `wasm-clang/` | yes, except `clang` and `lld` | memfs and sysroot from CppEditor; clang/lld by `copy-runtimes.mjs` (from `../CppEditor/toolchain` or the CppEditor GitHub release) |

`clang` (30 MB) and `lld` (19 MB) exceed Cloudflare Pages' 25 MiB per-file limit, so `pack-embed.mjs`
deletes them from `dist/` and the Pages Function streams them from the release. `pack-embed.mjs` warns
about any other file over the limit.

**Deploying:** the CI `e2e` job uploads `dist/` (and `functions/`) to the Cloudflare Pages project
`idemulti` (https://ide.classinteractives.co.uk, also https://idemulti.pages.dev) with wrangler, on pushes to `main` once every test has passed.
It is a Direct Upload project, not Git-connected, because Cloudflare's builders cannot make the .NET
bundle. The secrets are `CLOUDFLARE_API_TOKEN` (Cloudflare Pages: Edit) and `CLOUDFLARE_ACCOUNT_ID`.

## Design rules

- **No cross-origin isolation, no SharedArrayBuffer.** All input comes from the Test Input box up
  front; nothing ever blocks waiting for the user. Don't add COOP/COEP: the embed has to work on sites
  that cannot send them.
- **Stop is `worker.terminate()`**, then a fresh worker is prewarmed. It must work in an endless loop,
  so never make a runtime run on the page's thread.
- **Output is capped** (`OUTPUT_MAX_CHARS` / `OUTPUT_MAX_LINES`): `Output.write` posts `limit` and
  throws `OutputLimitError`, and the host terminates the worker. Python's stream sink swallows that
  error, because Pyodide logs anything a stream handler throws.
- **No native dialogs** (`alert`/`confirm`/`prompt`): use `dialog.ts`.
- Theme comes from CSS variables under `.mlide[data-theme]`; check new colours in both themes.
- TypeScript is strict with `noUnusedLocals`/`noUnusedParameters`; the build fails on type errors.

## Things that will bite you

### Python
- Pyodide's JSPI is deleted before loading: terminating a worker mid-JSPI call can kill the tab.
- stdin is given to Pyodide as a `read` handler (`StdinBytes`), never its `stdin` callback, which
  reports end of input at 8,192 bytes and keeps the leftovers for the next run. RESET makes a new
  `sys.stdin` each run.
- Files are mounted in `/work` and the run chdirs there; never walk `/` (it holds Pyodide's stdlib).
  `gc.collect()` runs before collecting files, so files a program never closed are flushed.
- **tkinter and turtle** (`python/tk/`): pythoncoder's pure-Python tkinter package and CPython 3.13's
  unmodified `turtle.py` (copied via miniboard; keep the three in step), a chunk loaded only for a
  program that imports them (`usesTk`), written to `/lib/mc_tk`. Python posts drawing ops as `tk`
  batches (gathered for 16 ms) to `src/ide/tk/renderer.ts` in the Window pane (`tk/pane.ts`).
  pythoncoder blocks the worker on shared memory to ask the page things; **here nothing waits for
  the page**, so `_coder_tk_host.py` (ours) answers instead: the screen is 1366x768, widget sizes
  come from its own pack / grid / place estimate (`_Layout`), and message boxes and prompts
  (`textinput`, `simpledialog`) read the Test Input. Delays spin the worker (`tk_sleep`), so an
  animation is seen. `mainloop()` / `done()` return at once (patched in `TK_SETUP`); after the
  program's last line `tkEventLoop` runs `_ide_tk_step()` a turn at a time, awaiting between turns
  so the page's `tk-events` (posted through `RunnerHost.tell`) arrive. It ends when the window
  closes, the program quits, or (turtle, `idle_exit`) nothing could still happen. A program's own
  `while True: update()` loop draws but cannot see keys. RESET restores `time.sleep`.
  `test/pythonTk.test.ts` runs the package and the host under native Python; `e2e/tkinter.spec.ts`
  drives the real thing.

### JavaScript
- Every JS run gets a fresh worker (`singleUse`), because a program can leave timers and listeners.
- Error positions are reported by line only: column numbers through `eval` are not reliable.

### Java (from jcoder; see its CLAUDE.md for the long version)
- A fresh compiler session per run: a compiler that has generated WebAssembly overflows its stack on
  the next compile.
- The injected Java (`javaSupport.ts`, `javaFileSystem.ts`) is TypeScript template literals: a Java
  `"\n"` must be written `"\\n"`. `javaSupport.test.ts` checks every literal closes on its own line.
- `BufferedReader(new InputStreamReader(System.in))` works through an injected `InputStreamReader`
  that reads console lines over the same channel as the injected `Scanner`. `PrintWriter` is injected
  too (it wraps `System.out` and file writers, `printf`, try-with-resources).
- **Trace** (`java/javaTrace.ts`): tree-sitter parses the source and calls are spliced in on the same
  lines (a step before each statement, `e`/`try…finally x` around each method, constructor and block
  lambda, `return r(line, …)`, `implements __McFields` on each class and record so objects can be
  shown without reflection). The recorder `__McTrace` (Java, in the same file) sends each step as
  JSON over the stderr command channel (`COMMAND_CHAR` + `T`); `InputBridge.finishCommand` hands it
  on. Locals are listed only when surely assigned and only the innermost function's (a lambda may
  read only effectively final captures). A function with no value to return ends on a return step
  (`__McTrace.v`, as every language's trace does, so the last line's output is seen), but only where
  `completesNormally` is sure the end is reachable: javac refuses an unreachable statement, which
  would cost the whole trace. javac refusing the traced source returns `trace-refused`
  and the worker runs it again untraced with a note: keep that fallback. The step limit throws
  `__McTraceLimit extends Error`, so `catch (Exception e)` does not swallow it. TeaVM's
  `getSimpleName()` throws for array classes, so the recorder names arrays itself, and nothing in
  it may throw into the program. `test/javaTrace.test.ts` compiles and runs traced programs with a
  desktop JDK (skipped without `javac`); the browser is still the final check for TeaVM's class
  library.

### .NET
- The worker defines `importScripts` and `dotnetSidecar` before dotnet.js loads, or the runtime
  misclassifies the module worker and hangs (`dotnet/workerEnvironment.ts`).
- `UseSystemResourceKeys` is **false** in the csproj: the WASM default prints resource keys
  ("Arg_IndexOutOfRangeException") instead of messages, including in a student's `e.Message`.
- Webcil and trimming stay off (Roslyn reads the framework assemblies as references).
- Files are mounted at `/`, the runtime's working directory, and cleared before each run.
- **Trace** (`runtime/DotNetCoder.Runner/TraceRewriter.cs`, `TraceRecorder.cs`): after the student's
  own compile succeeds, Roslyn rewrites the trees (a `Line` call before each statement with the
  in-scope, definitely-assigned locals; `Enter`/`try…finally Leave` around each body; `return Ret(…)`)
  and compiles again. A rewrite the compiler refuses runs the program untraced with a note, so keep
  that fallback. The added `__MultiCoderTrace` class is source in the program and reaches the
  recorder through `AppContext` data: `make-references.mjs` keeps the runner out of the references.
  Async methods, iterators and VB lambdas are not traced (resumed from elsewhere, so Enter/Leave
  would lie). Never enumerate a non-framework `IEnumerable` in a snapshot: it runs student code.
  `npm run test:runtime` covers it (`TraceTests.cs`).
- `runtime/build-runtime.sh` once died silently on Windows: a `[ … ] && …` as the last command of a
  `while` loop returned 1 under `pipefail`. Keep that `if … then … fi`.

### C++ (Clang 8 via binji's wasm-clang, `cpp/wasmClang.ts`)
- **memfs's `fd_read` ignores the file size**: it always fills the buffer from whatever memory follows
  the file and never reports end of file. `App.fileCalls` wraps `path_open`/`fd_read`/`fd_pread`/
  `fd_seek`/`fd_write`/`fd_close` to track each file's position and clamp reads. Do not remove it.
- **memfs traps on the append flag**: `path_open` strips it and `fd_write` seeks to the end first,
  borrowing the first iovec's 8 bytes for fd_seek's result.
- The sysroot is **wasi_unstable**: whence is CUR=0, END=1, SET=2 (preview1 later reordered them).
- Each run gets a fresh MemFS (sysroot re-untarred from memory) so no file leaks between runs; clang
  and lld modules are compiled once per worker.
- No C++ exceptions (`-cc1` defaults to none; enabling them needs a sysroot built with EH).
  `clock_time_get` is implemented so `time(0)` and `<chrono>` work.
- **Trace** (`cpp/cppTrace.ts`): tree-sitter parses the source and calls are spliced in on the same
  lines (`__mc::__F __mc_f("name");` first in each body, `__mc::__l(line, "a,b", a, b);` before each
  statement, `return __mc::__r(line, e)`, a public `__mc_fields` on each class and struct). The
  recorder is C++ source put in front of the program, then `#line 1 "main.cpp"`; it keeps each
  frame's variables as addresses plus a typed reader, so a caller's variables are read afresh at
  every step. Values are read with `if constexpr` and SFINAE (containers by `begin`/`end`, adaptors
  through a derived class reaching their protected `c`), never by calling student code, and a
  pointer is followed only inside `__builtin_wasm_memory_size`. Everything spliced in is named
  `__…`, out of reach of a student's `#define F first`. Steps go to stderr as `\x02T` + JSON + newline
  (`TraceStream` takes them out); the limit writes `\x02T!` and `_Exit(0)`s. Clang refusing the
  traced source builds the program as written and runs it with a note: keep that fallback. This
  Clang's wasm backend has no atomics, so the recorder must not have a function-local static or
  `inline` variable with a constructor (its guard is an atomic). `test/cppTrace.test.ts` compiles
  traced programs with the real Clang (skipped without `public/runtimes/wasm-clang/clang`), and
  `test/fixtures/cppTrace/` holds programs of many shapes that must print the same traced.

### Embed bundle
- Both Vite configs use `base: './'`, so worker URLs resolve relative to the module
  (`new URL('assets/…', import.meta.url)`). The embed build defines `__MC_EMBED__`, which makes the
  default `runtimeBaseUrl` the site the bundle was loaded from (`<site>/embed/multicoder.js` → `<site>/`).
- A cross-origin embed starts workers from a `blob:` that imports the real script (`startWorker.ts`),
  so every runtime file needs `Access-Control-Allow-Origin` (`public/_headers`).
- `e2e/embed.spec.ts` serves `dist/` as a second origin through `page.route` and mounts the bundle
  from a third.

### Post-Run Trace Mode (all languages)
- A replay debugger, not a live one: pausing a program would need the worker to block on the page
  (SharedArrayBuffer), which the design rules forbid. Stepping over / into / out / continue is worked
  out on the page from each step's call depth (`trace/debug.ts`).
- Steps stream to the page as the program runs (`workers/traceSink.ts` → `trace-part`, then
  `trace-end`), so Stop, timeouts and crashes still leave a trace. A step carries only the heap
  objects that changed, with a `full` keyframe every 200; `trace/deltas.ts` (`TraceStore`) rebuilds
  them. Recording stops at the step setting (`RunRequest.traceMaxSteps`, 1,000–50,000) or 64 MB.
  Object ids must last the whole run in every recorder (deltas and the draggable diagram key on them).
- With breakpoints (`RunRequest.breakpoints`), recorders count steps but record nothing until a
  breakpoint line is first reached, and report the count (`skipped`; Java and C++ send `s<n>`).
- Workers say why a run ended (`done.reason`, `EndReason`); `ending.ts` puts it in words.
- A run that reports an error (`Ending.error`, or anything on stderr) gets the **Errors** tab
  (`.mlide-errors`, a second `OutputPane`): its stderr and the ending in full, never cut back to a
  trace step, cleared by the next run. The status line keeps a "(see errors)" link outside its
  ellipsis. The errors pane must not have the `.mlide-output` class (e2e locates the output by it).
- The editor is read-only in trace mode; Exit / Esc / ✕ / a new run / `setCode` leave it.

### Sharing (`src/site/share/`)
- `links.ts` is the format, with no DOM or network: `#code=<deflated JSON, base64url>` holds the
  program; `?lang=&gist=user/id/file`, `?lang=&github=owner/repo/branch/path` and
  `?lang=&drive=id&name=` name a hosted file, with `#with=` for its Test Input and data files; `?embed`
  hides the header, for an iframe. Links already handed out must keep working. A program goes in the
  fragment, so no server sees it. Limits: 8,000 characters for a link, 50,000 for embed code.
- On the site a link **adds its program to the history** (below). `history.state` holds the entry's id, so
  a reload returns to it while following the link again adds a fresh copy (or refreshes one still
  `untouched`); moving to another program takes the link out of the address.
- **In an iframe** (`?embed`) there is no history: the program has a storage namespace of its own
  (`shareId`, passed as `problemId`), written to IndexedDB *before* `mountIDE` (`openShared`).
  `<id>:shared` holds the version the visitor's copy came from: an unchanged copy follows the hosted
  file, a changed one is kept and the new version offered.
- Opening a hosted link fetches the raw file only, never GitHub's API (about 60 requests an hour per
  network, which a class shares). Only the wizard lists gists, repositories and folders.
- The wizard's last step calls the same `fetchSource` as opening a link, so a private file is found
  by the sharer and not by the class.
- Drive answers a private file with a redirect to a sign-in page and a 200; the function goes by
  `Content-Disposition`, which only a real download has. It takes an id, never an address, so it is
  not an open proxy. The dev and preview servers run the same function (`vite.config.ts`).
- `test/share.test.ts`, `e2e/share.spec.ts` (GitHub and Drive played through `page.route`).

### History (`src/ide/history/`, `IdeOptions.history`, off by default, on for the site)
- One entry is one program in one language with its Test Input, kept files and breakpoints. Without the
  option the IDE keeps one program per language (`keys().code`), as embedding sites expect: both paths
  live in `index.ts` (`saveNow`, `switchLanguage`, `restore`).
- `<problem>:history` is the index and `<problem>:history:<id>` each program. **Change the index only
  through `Store.update`** (one transaction): a share link opens a second tab, and two tabs writing
  back what they read would lose programs. The program on screen is never the one dropped.
- A new program is stored only once it is changed, so New twice leaves nothing behind. Whether it
  changed is decided by comparing with what was last stored, never from editor events, which loading a
  program fires too. `saveToHistory` reads everything before its first `await`.
- A shared entry keeps the program as shared in `<id>:original`, deleted with it. Reset (↺, `resetItem`)
  fetches a hosted one afresh through `HistoryOptions.refetch` (its link is in `shared.link`; `src/ide`
  knows nothing of links) and falls back to that copy.
- Choosing a language goes to the program last `used` in it, except on an unchanged one made with New.
- `editor.open` empties the undo history; otherwise undo would put one program's code in another.

### Autocomplete (`src/ide/complete/`)
- One completion extension per language (`completionFor`, in the editor's `complete` Compartment),
  set as `autocompletion({ override })`: an override replaces the language packages' own sources, so
  every source asks for them itself (`languageResults`). Off (`IdeOptions.autocomplete`,
  `setAutocomplete`) is `override: []`: no suggestions at all, for competitions.
- **Python is Jedi in a Pyodide of its own** (`workers/complete.worker.ts`, `workers/python/complete.py`,
  page side `complete/jedi.ts`), ported from miniboard. **Never a run's worker**: a run can hold that
  one indefinitely. It starts 1.5 s after a Python editor is focused, ends when the language changes,
  and until it is ready lang-python's own suggestions show. Python data files go to it as modules in
  `/work`, so `import helper` completes. Jedi and parso are Pyodide's wheels, committed in
  `vendor/pyodide/` and copied beside Pyodide by `copy-runtimes.mjs` only if their sha256 matches
  `pyodide-lock.json`: update them with Pyodide.
- **C# and VB are Roslyn** (`runtime/DotNetCoder.Runner/Completion.cs`, page side `complete/dotnet.ts`):
  `LookupSymbols` after a dot (instance members and reduced extension methods on a value, statics on
  a type name), names in scope by prefix otherwise. It runs in the **run worker**, between runs
  (`RunnerHost.complete`: null while a run is active or the worker is loading, and a run cancels
  waiting asks), so no second 75 MB runtime. One compilation per language is kept and only its tree
  is replaced, which took a warm request from ~70 ms to ~15 ms on desktop (~105 ms C#, ~230 ms VB in
  the browser). Signatures come from a separate `Describe`, only for the item on show: writing one
  per item was most of the time. `nums.Ad` followed by another line parses as a declaration, so
  `MembersOf` re-binds such a left side as an expression. `CompletionTests.cs` covers it.
- **Java and C++ use declared types** (`complete/declared.ts`): the editor's own Lezer tree (not
  tree-sitter: it is already on the page) gives each variable's declared type, own classes and
  structs, and free functions; the receiver before the dot is read as text (`chainBefore`) and
  followed through calls, indexes, `var`/`auto`, for-each and generics. Members come from
  `javaMembers.json` (regenerate with `java scripts/JavaMembers.java > src/ide/complete/javaMembers.json`:
  reflection over a desktop JDK, inherited members and generic types included; Scanner limited to the
  injected one's methods; a lazy chunk) and `cppMembers.ts` (by hand). An unknown type falls back to
  `basic.ts`.
- **JavaScript** (`complete/javascript.ts`): lang-javascript's own plus the worker's globals; after a
  dot, members by kind of value (a global, `require('fs')`, a literal, a call whose result is known,
  or a variable declared as one), read from this browser's own prototypes; else the property names
  the program already uses.
- Everywhere else (and as the fallback) `basic.ts`: keywords, common names, templates and the
  program's words. VB ignores the legacy mode's lower-case keyword list.

### Tests
- After a traced run the output pane shows the output as at the trace step on screen (step 0), so e2e
  waits on the status bar (`runAndWait`), not on the output text.
- Writing `.ts` files through a Bash heredoc has turned `\\n` into `\n` before; use the editor tools.
- On Windows, Python's default file encoding is cp1252: pass `encoding='utf-8'` in any script that
  edits these files.
