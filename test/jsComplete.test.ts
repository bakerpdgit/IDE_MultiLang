import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { javascriptSource, kindOf, receiverBefore } from '../src/ide/complete/javascript';
import { LANGUAGES } from '../src/ide/languages';

// JavaScript suggestions without types (src/ide/complete/javascript.ts).

async function suggest(text: string): Promise<CompletionResult | null> {
  const pos = text.indexOf('|');
  const doc = text.slice(0, pos) + text.slice(pos + 1);
  const state = EditorState.create({ doc, extensions: [LANGUAGES.find((l) => l.id === 'javascript')!.editor()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return (await javascriptSource(new CompletionContext(state, pos, false))) as CompletionResult | null;
}
const labels = (r: CompletionResult | null) => (r ? r.options.map((o) => o.label) : []);

describe('JavaScript: what stands before a dot', () => {
  it('reads a chain with calls, indexes and strings whole', () => {
    const at = (t: string) => receiverBefore(t, t.length);
    expect(at('x = words[0].split(" ")')).toBe('words[0].split(" ")');
    expect(at('console')).toBe('console');
    expect(at('  a.b.c')).toBe('a.b.c');
    expect(at('f("a)b")')).toBe('f("a)b")');
    expect(at('if (x) y')).toBe('y');
    expect(at('"hi"')).toBe('"hi"');
    expect(at('x = (')).toBe('');
  });
  it('tells the kind from the value or the declaration', () => {
    const doc = 'const fs = require("fs");\nlet line = fs.readFileSync(0, "utf8");\nlet words = line.split(" ");\nconst seen = new Set();\nlet n = parseInt(words[0]);';
    expect(kindOf('fs', doc)).toBe('module:fs');
    expect(kindOf('line', doc)).toBe('string');
    expect(kindOf('words', doc)).toBe('array');
    expect(kindOf('seen', doc)).toBe('set');
    expect(kindOf('n', doc)).toBe('number');
    expect(kindOf('Math', doc)).toBe('global:Math');
    expect(kindOf('words.length', doc)).toBe('number');
    expect(kindOf('words[0]', doc)).toBeNull();
    expect(kindOf('mystery', doc)).toBeNull();
  });
});

describe('JavaScript suggestions', () => {
  it('offers the members of what is before the dot', async () => {
    expect(labels(await suggest('Math.|'))).toEqual(expect.arrayContaining(['sqrt', 'floor', 'PI']));
    expect(labels(await suggest('console.|'))).toEqual(['debug', 'dir', 'error', 'info', 'log', 'table', 'warn']);
    const words = labels(await suggest('let words = "a b".split(" ");\nwords.|'));
    expect(words).toEqual(expect.arrayContaining(['push', 'map', 'join', 'length']));
    expect(words).not.toContain('toUpperCase');
    expect(labels(await suggest('let s = "hi";\ns.toUpperCase().|'))).toEqual(expect.arrayContaining(['trim', 'padStart']));
    expect(labels(await suggest('const fs = require("fs");\nfs.r|'))).toEqual(expect.arrayContaining(['readFileSync', 'readdirSync']));
    expect(labels(await suggest('let s = "hi";\ns?.|'))).toContain('includes');
  });
  it('falls back to the property names the program uses', async () => {
    expect(labels(await suggest('const p = getPoint();\nconsole.log(p.x, p.y);\np.|'))).toEqual(expect.arrayContaining(['x', 'y', 'log']));
  });
  it('offers the worker’s globals with the program’s own names', async () => {
    const r = labels(await suggest('let total = 0;\nto|'));
    expect(r).toContain('total');
    expect(labels(await suggest('req|'))).toContain('require');
    expect(labels(await suggest('inp|'))).toContain('input');
  });
  it('is quiet on numbers, in strings and in comments', async () => {
    expect(await suggest('let x = 1.|')).toBeNull();
    expect(await suggest('let s = "a.|"')).toBeNull();
    expect(await suggest('// Math.|')).toBeNull();
  });
});
