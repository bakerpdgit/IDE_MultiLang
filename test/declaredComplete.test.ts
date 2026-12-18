import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { declaredSource, parseType, typeText } from '../src/ide/complete/declared';
import { LANGUAGES } from '../src/ide/languages';

// Java and C++ members after a dot, from declared types (src/ide/complete/declared.ts).

async function suggest(id: 'java' | 'cpp', text: string): Promise<CompletionResult | null> {
  const pos = text.indexOf('|');
  const doc = text.slice(0, pos) + text.slice(pos + 1);
  const state = EditorState.create({ doc, extensions: [LANGUAGES.find((l) => l.id === id)!.editor()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return (await declaredSource(id)(new CompletionContext(state, pos, false))) as CompletionResult | null;
}
const labels = (r: CompletionResult | null) => (r ? r.options.map((o) => o.label) : []);
const detail = (r: CompletionResult | null, label: string) => r?.options.find((o) => o.label === label)?.detail;

const java = (body: string, fields = '') => `import java.util.*;\n\nclass Main {\n${fields}\n  public static void main(String[] args) {\n${body}\n  }\n}\n`;

describe('types as written', () => {
  it('parses generics, arrays, std:: and references', () => {
    expect(typeText(parseType('std::vector<std::pair<int, std::string>>&')!)).toBe('vector<pair<int, string>>');
    expect(typeText(parseType('Map.Entry<String, Integer>[]')!)).toBe('Map.Entry<String, Integer>[]');
    expect(typeText(parseType('const string&')!)).toBe('string');
    expect(typeText(parseType('List<? extends Number>')!)).toBe('List<Number>');
  });
});

describe('Java', () => {
  it('a String, a Scanner and System.out', async () => {
    const s = await suggest('java', java('    String name = "Ada";\n    name.|'));
    expect(labels(s)).toEqual(expect.arrayContaining(['length', 'charAt', 'substring', 'toUpperCase', 'equals']));
    expect(labels(s)).not.toContain('valueOf');
    expect(detail(s, 'length')).toBe('int');
    expect(labels(await suggest('java', java('    Scanner sc = new Scanner(System.in);\n    sc.|')))).toEqual(
      ['close', 'hasNext', 'hasNextDouble', 'hasNextInt', 'hasNextLine', 'next', 'nextBoolean', 'nextDouble', 'nextFloat', 'nextInt', 'nextLine', 'nextLong'],
    );
    expect(labels(await suggest('java', java('    System.out.|')))).toEqual(expect.arrayContaining(['println', 'print', 'printf']));
    expect(labels(await suggest('java', java('    System.|')))).toEqual(expect.arrayContaining(['out', 'in', 'currentTimeMillis']));
  });

  it('statics on a class name, instance members on a value', async () => {
    const m = labels(await suggest('java', java('    double r = Math.|')));
    expect(m).toEqual(expect.arrayContaining(['sqrt', 'max', 'PI', 'random']));
    expect(labels(await suggest('java', java('    int n = Integer.|')))).toEqual(expect.arrayContaining(['parseInt', 'MAX_VALUE', 'valueOf']));
  });

  it('follows generics through calls, var and for-each', async () => {
    const list = await suggest('java', java('    ArrayList<String> names = new ArrayList<>();\n    names.|'));
    expect(labels(list)).toEqual(expect.arrayContaining(['add', 'get', 'size', 'remove', 'contains', 'isEmpty']));
    expect(labels(await suggest('java', java('    List<String> names = new ArrayList<>();\n    names.get(0).|')))).toContain('toUpperCase');
    expect(labels(await suggest('java', java('    var sc = new Scanner(System.in);\n    sc.|')))).toContain('nextLine');
    expect(labels(await suggest('java', java('    String line = "a b";\n    String[] words = line.split(" ");\n    words.|')))).toEqual(['length']);
    expect(labels(await suggest('java', java('    String[] words = {"a"};\n    for (String w : words) {\n      w.|\n    }')))).toContain('trim');
    const entries = java('    HashMap<String, Integer> counts = new HashMap<>();\n    for (Map.Entry<String, Integer> e : counts.entrySet()) {\n      e.|\n    }');
    const e = await suggest('java', entries);
    expect(labels(e)).toEqual(expect.arrayContaining(['getKey', 'getValue', 'setValue']));
    expect(detail(e, 'getKey')).toBe('String');
    const m = await suggest('java', java('    HashMap<String, Integer> counts = new HashMap<>();\n    counts.|'));
    expect(detail(m, 'getOrDefault')).toBe('Integer');
    expect(labels(await suggest('java', java('    var counts = new HashMap<String, Integer>();\n    for (var k : counts.keySet()) {\n      k.|\n    }')))).toContain('length');
  });

  it('the program’s own classes, fields and methods', async () => {
    const src = `class Dog {\n  String name;\n  static int count;\n  Dog(String n) { name = n; }\n  void bark() {}\n  String getName() { return name; }\n}\nclass Main {\n  public static void main(String[] args) {\n    Dog d = new Dog("Rex");\n    d.|\n  }\n}\n`;
    expect(labels(await suggest('java', src))).toEqual(['name', 'bark', 'getName']);
    expect(labels(await suggest('java', src.replace('d.|', 'd.getName().|')))).toContain('length');
    expect(labels(await suggest('java', src.replace('d.|', 'Dog.|')))).toEqual(['count']);
  });

  it('leaves what it cannot place to the basic list', async () => {
    expect(labels(await suggest('java', java('    mystery.|')))).not.toContain('substring');
    expect(labels(await suggest('java', java('    String total = "";\n    mystery.to|')))).toContain('total');
    expect(await suggest('java', java('    double x = 1.|'))).toBeNull();
  });
});

const cpp = (body: string, before = '') => `#include <bits/stdc++.h>\nusing namespace std;\n${before}\nint main() {\n${body}\n  return 0;\n}\n`;

describe('C++', () => {
  it('strings, vectors and maps, std:: or not', async () => {
    expect(labels(await suggest('cpp', cpp('  string s = "hi";\n  s.|')))).toEqual(expect.arrayContaining(['size', 'substr', 'find', 'push_back', 'length']));
    const v = await suggest('cpp', cpp('  std::vector<int> v;\n  v.|'));
    expect(labels(v)).toEqual(expect.arrayContaining(['push_back', 'size', 'back', 'begin']));
    expect(detail(v, 'back')).toBe('int');
    const m = await suggest('cpp', cpp('  map<string, int> ages;\n  ages.|'));
    expect(labels(m)).toEqual(expect.arrayContaining(['count', 'find', 'insert', 'at']));
    expect(detail(m, 'at')).toBe('int');
    expect(labels(await suggest('cpp', cpp('  cout.|')))).toContain('precision');
    expect(labels(await suggest('cpp', cpp('  ifstream in("data.txt");\n  in.|')))).toEqual(expect.arrayContaining(['is_open', 'close', 'eof']));
  });

  it('follows indexes, auto and range-for', async () => {
    expect(labels(await suggest('cpp', cpp('  vector<string> words;\n  words[0].|')))).toContain('substr');
    expect(labels(await suggest('cpp', cpp('  vector<string> words;\n  auto w = words.front();\n  w.|')))).toContain('substr');
    expect(labels(await suggest('cpp', cpp('  map<string, int> m;\n  for (auto& p : m) {\n    p.|\n  }')))).toEqual(['first', 'second']);
    expect(labels(await suggest('cpp', cpp('  vector<pair<int, string>> v;\n  v[0].second.|')))).toContain('length');
    expect(labels(await suggest('cpp', cpp('  string s;\n  for (char c : s) {\n    c.|\n  }')).then((r) => r))).not.toContain('substr');
  });

  it('structs, pointers and std::', async () => {
    const before = 'struct Point {\n  int x;\n  int y;\n  double len() const { return 0; }\n};';
    expect(labels(await suggest('cpp', cpp('  Point p;\n  p.|', before)))).toEqual(['x', 'y', 'len']);
    expect(labels(await suggest('cpp', cpp('  Point* q = new Point();\n  q->|', before)))).toEqual(['x', 'y', 'len']);
    expect(labels(await suggest('cpp', cpp('  std::|')))).toEqual(expect.arrayContaining(['vector', 'cout', 'sort', 'getline']));
  });
});
