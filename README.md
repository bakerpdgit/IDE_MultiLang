# MultiCoder

A lightweight editor that runs **Python, JavaScript, Java, C++, C# and Visual Basic** entirely in the
browser. Nothing is installed and no code is sent to a server.

- One editor, with the language chosen from a dropdown.
- All input comes from a **Test Input** box, given to the program up front.
- **Stop** always works, even in an endless loop: the program's environment is thrown away and a fresh
  one started.
- **Data files**: create, upload and edit files for the program to read. Files it writes appear
  afterwards and carry over to the next run. Files can be kept in the browser.
- **turtle and tkinter** (Python): the window is drawn beside the editor, and answers clicks and keys.
- **Trace** (every language): after a run, drag through every step to see each variable, Python Tutor
  style.
- Code, input and kept files are saved in the browser, per problem.

It is a standalone site and also a drop-in bundle for other sites: see the site's **Help & embedding**
page, which documents `mountIDE` and offers the bundle as a zip.

| Language | Engine |
|---|---|
| Python 3.13 | Pyodide |
| JavaScript | the browser's engine, with Node-style `require('fs')`, `readline` and `process` |
| Java 21 | OpenJDK `javac` and TeaVM, both WebAssembly |
| C++17 | Clang 8 and lld (binji's wasm-clang) |
| C#, VB.NET | Roslyn and the .NET runtime, WebAssembly |

## Development

```
npm install
npm run dev               # http://localhost:3000
npm run build             # dist/ (the site) and dist-embed/ (the bundle), plus the zip
npm test                  # unit tests
npm run test:e2e          # Playwright, every language through its real runtime
```

C# and VB need the .NET bundle, built once with `npm run build:runtime` (the .NET SDK and the
`wasm-tools` workload are required). Everything else is fetched or copied by `npm run dev` / `npm run
build`. CLAUDE.md has the details and the pitfalls.

Hosting: Cloudflare Pages, deploying `dist/` with the `functions/` folder (which serves the C++
compiler from a GitHub release, being too large for Pages itself).

Licences of the bundled compilers and runtimes: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
