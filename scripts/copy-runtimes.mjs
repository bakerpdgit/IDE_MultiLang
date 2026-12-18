// Copies runtime files that come from npm packages into public/runtimes/ (gitignored), so the dev
// server, the site build and the embed bundle all serve them from the same place, never a CDN.
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const root = join(import.meta.dirname, '..');
const PYODIDE_FILES = ['pyodide.mjs', 'pyodide.asm.js', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
const src = join(root, 'node_modules', 'pyodide');
const version = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8')).version;
const dest = join(root, 'public', 'runtimes', 'pyodide');
mkdirSync(dest, { recursive: true });
let copied = 0;
for (const f of PYODIDE_FILES) {
  const from = join(src, f);
  const to = join(dest, f);
  if (existsSync(to) && statSync(to).size === statSync(from).size && statSync(to).mtimeMs >= statSync(from).mtimeMs) continue;
  copyFileSync(from, to);
  copied++;
}
console.log(`runtimes: pyodide ${version} (${copied} file(s) copied)`);

// Jedi and parso, for autocomplete in its own worker (src/workers/complete.worker.ts). Pyodide's own
// wheels, not in the npm package: committed in vendor/pyodide/ and checked against the lock file, so
// a wheel from another Pyodide version can never be served beside this one.
{
  const lock = JSON.parse(readFileSync(join(src, 'pyodide-lock.json'), 'utf8'));
  for (const name of ['jedi', 'parso']) {
    const p = lock.packages[name];
    if (!p) throw new Error(`pyodide-lock.json has no ${name}`);
    const from = join(root, 'vendor', 'pyodide', p.file_name);
    if (!existsSync(from)) throw new Error(`vendor/pyodide/${p.file_name} is missing (Pyodide ${version} needs it)`);
    const bytes = readFileSync(from);
    if (createHash('sha256').update(bytes).digest('hex') !== p.sha256) throw new Error(`vendor/pyodide/${p.file_name} does not match pyodide-lock.json`);
    const to = join(dest, p.file_name);
    if (existsSync(to) && statSync(to).size === bytes.length) continue;
    writeFileSync(to, bytes);
    console.log(`runtimes: ${p.file_name} copied`);
  }
}

// tree-sitter and its Java and C++ grammars, for the trace instrumenters (src/workers/java/javaTrace.ts,
// src/workers/cpp/cppTrace.ts).
const treeSitterDir = join(root, 'public', 'runtimes', 'tree-sitter');
mkdirSync(treeSitterDir, { recursive: true });
for (const [pkg, file] of [['web-tree-sitter', 'web-tree-sitter.wasm'], ['tree-sitter-java', 'tree-sitter-java.wasm'], ['tree-sitter-cpp', 'tree-sitter-cpp.wasm']]) {
  const from = join(root, 'node_modules', pkg, file);
  const to = join(treeSitterDir, file);
  if (existsSync(to) && statSync(to).size === statSync(from).size && statSync(to).mtimeMs >= statSync(from).mtimeMs) continue;
  copyFileSync(from, to);
  console.log(`runtimes: ${file} copied`);
}

// clang and lld for C++: too big for git and for Cloudflare Pages (see functions/runtimes/wasm-clang).
// Taken from a CppEditor checkout beside this one if there is one, else from its GitHub release.
const clangDir = join(root, 'public', 'runtimes', 'wasm-clang');
const RELEASE = 'https://github.com/bakerpdgit/CppEditor/releases/download/Toolchain-v1';
for (const name of ['clang', 'lld']) {
  const to = join(clangDir, name);
  if (existsSync(to)) continue;
  const sibling = join(root, '..', 'CppEditor', 'toolchain', name);
  if (existsSync(sibling)) {
    copyFileSync(sibling, to);
    console.log(`runtimes: ${name} copied from ../CppEditor`);
    continue;
  }
  try {
    const r = await fetch(`${RELEASE}/${name}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    writeFileSync(to, new Uint8Array(await r.arrayBuffer()));
    console.log(`runtimes: ${name} downloaded`);
  } catch (e) {
    console.warn(`runtimes: could not get ${name} (${e.message}); C++ will not run locally`);
  }
}
