import { CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { sourceFor } from '../src/ide/complete';
import type { AskCompiler } from '../src/ide/complete/dotnet';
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
async function suggest(id: LangId, text: string, explicit = false, compiler: AskCompiler = async () => null): Promise<CompletionResult | null> {
  const pos = text.indexOf('|');
  const doc = text.slice(0, pos) + text.slice(pos + 1);
  const lang = LANGUAGES.find((l) => l.id === id)!;
  const state = EditorState.create({ doc, extensions: [lang.editor()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const source: CompletionSource = sourceFor(id, { jedi: idleJedi, compiler });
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

  it('C# and VB take Roslyn’s answer when there is one, and the basic list when there is not', async () => {
    const asked: unknown[] = [];
    const roslyn: AskCompiler = async (ask) => {
      asked.push(ask);
      if (ask.name) return JSON.stringify({ d: 'string string.ToUpper()' });
      return ask.code[ask.pos - 1] === '.' || /\.\w+$/.test(ask.code.slice(0, ask.pos))
        ? JSON.stringify({ member: true, items: [{ n: 'ToUpper', k: 'method', o: 2 }, { n: 'Length', k: 'property', o: 1 }] })
        : JSON.stringify({ member: false, items: [{ n: 'total', k: 'variable', o: 1 }] });
    };
    const m = await suggest('csharp', 'var s = "a";\ns.|', false, roslyn);
    expect(labels(m)).toEqual(['ToUpper', 'Length']);
    expect(m!.options[0]!.detail).toBe('+1 overload');
    expect(asked[0]).toMatchObject({ lang: 'csharp', pos: 15 });
    // The signature is asked for only when an item is shown (no DOM here to build it into).
    await Promise.resolve((m!.options[0]!.info as () => Promise<Node | null>)()).catch(() => null);
    expect(asked[1]).toMatchObject({ lang: 'csharp', pos: 15, name: 'ToUpper' });
    // Elsewhere: Roslyn's names, with the templates and keywords.
    const w = await suggest('csharp', 'int total = 0;\nfo|', false, roslyn);
    expect(labels(w)).toEqual(expect.arrayContaining(['total', 'for', 'foreach']));
    // No answer (a run in progress, or not loaded): the basic list, as before.
    const none = await suggest('vb', 'Module M\n    Sub Main()\n        Di|\n    End Sub\nEnd Module');
    expect(labels(none)).toContain('Dim');
  });
});
