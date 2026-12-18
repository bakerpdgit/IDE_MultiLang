import { CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { sourceFor } from '../src/ide/complete';
import { JediClient } from '../src/ide/complete/jedi';
import { LANGUAGES } from '../src/ide/languages';
import type { LangId } from '../src/ide/runner/protocol';

// What each language suggests when Jedi is not there (src/ide/complete/): keywords, common names,
// templates and the program's own words, and nothing inside strings or comments.

// A client that never started: every request answers null, as before Jedi is ready.
const idleJedi = new JediClient('/', () => {
  throw new Error('no worker in this test');
});

/** The suggestions at `|` in `text`, typed (not asked for with Ctrl+Space). */
async function suggest(id: LangId, text: string, explicit = false): Promise<CompletionResult | null> {
  const pos = text.indexOf('|');
  const doc = text.slice(0, pos) + text.slice(pos + 1);
  const lang = LANGUAGES.find((l) => l.id === id)!;
  const state = EditorState.create({ doc, extensions: [lang.editor()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const source: CompletionSource = sourceFor(id, idleJedi);
  return (await source(new CompletionContext(state, pos, explicit))) as CompletionResult | null;
}

const labels = (r: CompletionResult | null) => (r ? r.options.map((o) => o.label) : []);

describe('Autocomplete: keywords, templates and the program’s words', () => {
  it('Java offers keywords, common classes, templates and the program’s own names', async () => {
    const r = await suggest('java', 'class Main {\n  int total = 0;\n  void f() {\n    to|\n  }\n}');
    expect(labels(r)).toEqual(expect.arrayContaining(['total']));
    const w = await suggest('java', 'class Main {\n  void f() {\n    S|\n  }\n}');
    expect(labels(w)).toEqual(expect.arrayContaining(['String', 'Scanner', 'System', 'static', 'sout']));
    // Both for-loop templates are offered, each once.
    const f = await suggest('java', 'class Main {\n  void f() {\n    fo|\n  }\n}');
    expect(labels(f).filter((l) => l === 'for')).toHaveLength(2);
    expect(f!.options.filter((o) => o.label === 'for').every((o) => typeof o.apply === 'function')).toBe(true);
  });

  it('C++ offers cout, vector and its templates', async () => {
    const r = await suggest('cpp', 'int main() {\n  c|\n}');
    expect(labels(r)).toEqual(expect.arrayContaining(['cout', 'cin', 'char', 'const']));
    expect(labels(await suggest('cpp', 'int main() {\n  ve|\n}'))).toContain('vector');
  });

  it('C# keeps its mode’s keywords and adds Console and cw', async () => {
    const r = await suggest('csharp', 'class P {\n  static void Main() {\n    C|\n  }\n}');
    expect(labels(r)).toEqual(expect.arrayContaining(['Console', 'class', 'cw']));
  });

  it('Visual Basic suggests its keywords capitalised, never the mode’s lower-case copies', async () => {
    const r = await suggest('vb', 'Module Program\n    Sub Main()\n        Di|\n    End Sub\nEnd Module');
    expect(labels(r)).toContain('Dim');
    const s = await suggest('vb', 'Module Program\n    S|\nEnd Module');
    expect(labels(s)).toEqual(expect.arrayContaining(['Sub', 'Select']));
    expect(labels(s)).not.toContain('sub');
  });

  it('after a dot offers only the program’s words, not keywords', async () => {
    const r = await suggest('java', 'class Main {\n  void f() {\n    System.out.println(1);\n    System.out.p|\n  }\n}');
    expect(labels(r)).toContain('println');
    expect(labels(r)).not.toContain('static');
  });

  it('is quiet inside strings and comments, and on a number', async () => {
    for (const [id, text] of [
      ['java', 'class Main { String s = "Sc|"; }'],
      ['java', 'class Main { // Sc|\n}'],
      ['cpp', 'int main() { /* co| */ }'],
      ['csharp', 'class P { string s = "Co|"; }'],
      ['vb', 'Module M\n    \' Di|\nEnd Module'],
      ['python', 'x = "pri|"'],
      ['python', '# pri|'],
      ['java', 'class Main { int n = 12|; }'],
    ] as [LangId, string][]) {
      expect(await suggest(id, text), `${id}: ${text}`).toBeNull();
    }
  });

  it('Python without Jedi shows lang-python’s own suggestions, templates included', async () => {
    const r = await suggest('python', 'total = 3\npr|');
    expect(labels(r)).toEqual(expect.arrayContaining(['print']));
    const t = await suggest('python', 'total = 3\nto|');
    expect(labels(t)).toContain('total');
  });

  it('JavaScript keeps lang-javascript’s own', async () => {
    const r = await suggest('javascript', 'const total = 3;\nto|');
    expect(labels(r)).toContain('total');
  });
});
