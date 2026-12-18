import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// Python autocomplete (src/ide/complete/jedi.ts, src/workers/complete.worker.ts): Jedi in a Pyodide
// of its own, asked through src/workers/python/complete.py.

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('Autocomplete: Jedi and parso served beside Pyodide', () => {
  it('are Pyodide’s own wheels, byte for byte (copy-runtimes.mjs checks this again before copying)', () => {
    const lock = JSON.parse(readFileSync(join(root, 'node_modules', 'pyodide', 'pyodide-lock.json'), 'utf8')) as {
      packages: Record<string, { file_name: string; sha256: string; depends: string[] }>;
    };
    for (const name of ['jedi', 'parso']) {
      const p = lock.packages[name]!;
      const bytes = readFileSync(join(root, 'vendor', 'pyodide', p.file_name));
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(p.sha256);
    }
    // Nothing else is needed to load Jedi.
    expect(lock.packages.jedi!.depends).toEqual(['parso']);
    expect(lock.packages.parso!.depends).toEqual([]);
  });
});

// The helper itself, under native Python with the same Jedi (skipped, saying why, without it).
const probe = spawnSync('python', ['-c', 'import jedi, sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'], { encoding: 'utf8' });
const haveJedi = probe.status === 0;
const helper = join(root, 'src', 'workers', 'python', 'complete.py');
const ask = (calls: string): unknown => {
  const script = `import importlib.util\nspec = importlib.util.spec_from_file_location('mc_complete', ${JSON.stringify(helper)})\nm = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\nprint(${calls})`;
  const r = spawnSync('python', ['-B', '-c', script], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};

describe.skipIf(!haveJedi)(`Autocomplete: the Jedi helper (complete.py)${haveJedi ? '' : ' — needs python 3.10+ with jedi installed'}`, { timeout: 60_000 }, () => {
  const work = mkdtempSync(join(tmpdir(), 'mc-jedi-'));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it('knows what a list and a module have', () => {
    const list = ask(`m.complete('z = [3, 4, 6]\\nz.', 2, 2)`) as { name: string; kind: string }[];
    expect(list.map((i) => i.name)).toEqual(expect.arrayContaining(['append', 'pop', 'sort']));
    expect(list.find((i) => i.name === 'append')?.kind).toBe('function');
    // No private names until one is begun.
    expect(list.some((i) => i.name.startsWith('_'))).toBe(false);
    const math = ask(`m.complete('import math\\nmath.sq', 2, 7)`) as { name: string }[];
    expect(math.map((i) => i.name)).toEqual(['sqrt']);
  });

  it('knows the program’s own names and a variable’s type, and describes one', () => {
    const own = ask(`m.complete('def area(w, h):\\n    return w * h\\n\\nar', 4, 2)`) as { name: string }[];
    expect(own.map((i) => i.name)).toContain('area');
    const str = ask(`m.complete('name = input()\\nname.up', 2, 7)`) as { name: string }[];
    expect(str.map((i) => i.name)).toEqual(['upper']);
    const info = ask(`m.describe('import math\\nmath.sq', 2, 7, 'sqrt')`) as { detail: string; doc: string };
    expect(info.detail).toMatch(/sqrt\(/);
    expect(info.doc.length).toBeGreaterThan(0);
    expect(ask(`m.describe('x = 1\\nx.', 2, 2, 'nothing_here')`)).toBeNull();
  });

  it('follows an import of a data file beside main.py', () => {
    writeFileSync(join(work, 'helper.py'), 'def shout(text):\n    return text.upper()\n');
    const root = JSON.stringify(work.replace(/\\/g, '/'));
    const found = ask(`m.complete('import helper\\nhelper.sh', 2, 9, ${root})`) as { name: string }[];
    expect(found.map((i) => i.name)).toEqual(['shout']);
  });

  it('never runs the program: a broken or hostile one just gets suggestions (or none)', () => {
    expect(Array.isArray(ask(`m.complete('import os\\nos.system("echo hi")\\nprint(', 3, 6)`))).toBe(true);
    expect(ask(`m.complete('def (:\\n  x.', 2, 4)`)).toEqual(expect.any(Array));
  });
});
