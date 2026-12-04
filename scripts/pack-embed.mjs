// After `vite build` (the site, dist/) and the embed build (dist-embed/):
//  - copies the embed bundle into dist/embed/, so a page elsewhere can load it from this site;
//  - zips it, with a quick-start and the notices, as dist/downloads/multicoder-embed.zip;
//  - drops clang and lld from dist/: they are larger than Cloudflare Pages allows for one file, and
//    functions/runtimes/wasm-clang/[name].ts serves them from a GitHub release instead.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { zipSync } from 'fflate';

const root = join(import.meta.dirname, '..');
const dist = join(root, 'dist');
const embed = join(root, 'dist-embed');
if (!existsSync(join(embed, 'multicoder.js'))) {
  console.error('pack-embed: dist-embed/multicoder.js is missing; run the embed build first.');
  process.exit(1);
}

for (const name of ['clang', 'lld']) rmSync(join(dist, 'runtimes', 'wasm-clang', name), { force: true });

cpSync(embed, join(dist, 'embed'), { recursive: true });

// The public site, written into the README and example. MULTICODER_URL=https://… npm run build
const SITE = (process.env.MULTICODER_URL || 'https://your-multicoder-site.example').replace(/\/?$/, '/');

const README = `MultiCoder embed bundle
=======================

Python, JavaScript, Java, C++, C# and VB.NET in one editor, all running in the visitor's browser.

  multicoder.js    the IDE, one ES module exporting mountIDE()
  multicoder.css   its styles (everything is scoped under .mlide)
  assets/          one worker script per language family; keep them beside multicoder.js

The language runtimes (about 130 MB in all, each loaded only when its language is used) are not in
this zip. Point runtimeBaseUrl at a MultiCoder site (${SITE}) or at your own copy of its runtimes/
folder. (Loading multicoder.js straight from a MultiCoder site's /embed/ folder needs no
runtimeBaseUrl at all.) See example.html, and the Help page of the site, for every option.

No special server headers are needed (no COOP/COEP). If your site has a Content-Security-Policy it
must allow: script-src 'unsafe-eval' 'wasm-unsafe-eval' (JavaScript runs through eval, the others
are WebAssembly), worker-src blob: and the runtime site, and connect-src the runtime site.

Third-party licences: THIRD-PARTY-NOTICES.md.
`;

const EXAMPLE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>MultiCoder embed example</title>
  <link rel="stylesheet" href="multicoder.css">
  <style>#ide { height: 640px; }</style>
</head>
<body>
  <div id="ide"></div>
  <script type="module">
    import { mountIDE } from './multicoder.js';
    const ide = mountIDE(document.getElementById('ide'), {
      problemId: 'example',                 // code and kept files are saved per problem
      languages: ['python', 'java', 'cpp'], // omit for all six
      runtimeBaseUrl: '${SITE}', // where runtimes/ is served from
      input: '3 4\\n',
      onRunComplete: (result) => console.log(result.exitCode, result.output),
    });
  </script>
</body>
</html>
`;

const files = {};
const add = (dir, prefix = '') => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) add(path, `${prefix}${name}/`);
    else files[`multicoder/${prefix}${name}`] = new Uint8Array(readFileSync(path));
  }
};
add(embed);
const text = (s) => new TextEncoder().encode(s);
files['multicoder/README.txt'] = text(README);
files['multicoder/example.html'] = text(EXAMPLE);
files['multicoder/THIRD-PARTY-NOTICES.md'] = new Uint8Array(readFileSync(join(root, 'THIRD-PARTY-NOTICES.md')));
mkdirSync(join(dist, 'downloads'), { recursive: true });
const zip = zipSync(files, { level: 9 });
writeFileSync(join(dist, 'downloads', 'multicoder-embed.zip'), zip);

// Cloudflare Pages refuses any file over 25 MiB; better to hear it here than from the deploy.
const big = [];
const scan = (dir) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) scan(path);
    else if (st.size > 25 * 1024 * 1024) big.push(`${relative(dist, path)} (${(st.size / 1048576).toFixed(1)} MiB)`);
  }
};
scan(dist);
if (big.length) console.warn(`pack-embed: larger than Cloudflare Pages allows: ${big.join(', ')}`);
console.log(`pack-embed: dist/embed/ and dist/downloads/multicoder-embed.zip (${(zip.length / 1024).toFixed(0)} KB)`);
