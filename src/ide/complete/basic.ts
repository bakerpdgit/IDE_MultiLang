/**
 * Suggestions for the languages with no smarter source yet (Java, C++, C#, VB): the language's
 * keywords and the names a beginner reaches for, a few templates (Tab takes the word, Enter the
 * template, as for Python's), and the words already in the program. After a dot only the
 * program's own words are offered: without types, a keyword there would only be noise.
 */
import { completeAnyWord, snippetCompletion as snip, type Completion, type CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete';
import type { LangId } from '../runner/protocol';
import { dedupe, inQuietPlace, languageResults } from './common';

const words = (list: string, type: string): Completion[] => list.split(/\s+/).filter(Boolean).map((label) => ({ label, type }));

/** Keywords, types and well-known names per language, as completions (each list once, at first use). */
const LISTS: Partial<Record<LangId, () => Completion[]>> = {
  java: () => [
    ...words(
      'abstract assert boolean break byte case catch char class continue default do double else enum extends final finally float for if implements import instanceof int interface long new package private protected public record return short static super switch this throw throws try var void while true false null',
      'keyword',
    ),
    ...words('String Scanner System Math Integer Double Character Boolean Long ArrayList List HashMap Map HashSet Set Arrays Collections LinkedList Queue Stack Random StringBuilder Object Exception', 'class'),
    ...words('println print printf nextLine nextInt nextDouble hasNextLine hasNextInt length charAt substring equals indexOf toUpperCase toLowerCase parseInt parseDouble size get add remove contains', 'function'),
  ],
  cpp: () => [
    ...words(
      'auto bool break case catch char class const constexpr continue default delete do double else enum false float for if inline int long namespace new nullptr private protected public return short signed sizeof static struct switch template this throw true try typedef typename unsigned using void while',
      'keyword',
    ),
    ...words('std string vector map set unordered_map pair queue stack deque array iostream fstream sstream algorithm cmath cstdlib', 'class'),
    ...words('cout cin cerr endl getline push_back pop_back size empty begin end sort find insert erase substr length to_string stoi stod max min abs sqrt pow swap', 'function'),
  ],
  csharp: () => [
    ...words('Console String List Dictionary HashSet Math Convert Random StringBuilder Array Exception', 'class'),
    ...words('WriteLine Write ReadLine Parse TryParse ToString Length Count Add Remove Contains Substring ToUpper ToLower Split Trim', 'function'),
  ],
  vb: () => [
    // The legacy VB mode's own list is lower case, so VB takes its keywords from here alone.
    ...words(
      'Module Class Structure Enum Sub Function Property Get Set End Dim As Integer Double String Boolean Char Long Decimal Object New Nothing True False If Then Else ElseIf Select Case For Each In To Step Next While Do Loop Until Exit Continue Try Catch Finally Throw Return Imports Public Private Protected Shared Const ByVal ByRef Of Me With Using And Or Not Xor AndAlso OrElse Is IsNot Mod',
      'keyword',
    ),
    ...words('Console Math Convert List Dictionary Random StringBuilder', 'class'),
    ...words('WriteLine Write ReadLine Parse ToString Length Count Add Contains Substring ToUpper ToLower Split Trim', 'function'),
  ],
};

/** Templates: the label is the word Tab puts in; Enter puts in the whole template. */
const TEMPLATES: Partial<Record<LangId, () => Completion[]>> = {
  java: () => [
    snip('for (int ${i} = 0; ${i} < ${n}; ${i}++) {\n\t${}\n}', { label: 'for', detail: 'loop', type: 'keyword' }),
    snip('for (${Type} ${item} : ${collection}) {\n\t${}\n}', { label: 'for', detail: 'each', type: 'keyword' }),
    snip('while (${condition}) {\n\t${}\n}', { label: 'while', detail: 'loop', type: 'keyword' }),
    snip('if (${condition}) {\n\t${}\n}', { label: 'if', detail: 'block', type: 'keyword' }),
    snip('System.out.println(${});', { label: 'sout', detail: 'System.out.println', type: 'keyword' }),
    snip('public static void main(String[] args) {\n\t${}\n}', { label: 'main', detail: 'method', type: 'keyword' }),
    snip('class ${Name} {\n\t${}\n}', { label: 'class', detail: 'definition', type: 'keyword' }),
  ],
  cpp: () => [
    snip('for (int ${i} = 0; ${i} < ${n}; ${i}++) {\n\t${}\n}', { label: 'for', detail: 'loop', type: 'keyword' }),
    snip('for (auto ${item} : ${collection}) {\n\t${}\n}', { label: 'for', detail: 'range', type: 'keyword' }),
    snip('while (${condition}) {\n\t${}\n}', { label: 'while', detail: 'loop', type: 'keyword' }),
    snip('if (${condition}) {\n\t${}\n}', { label: 'if', detail: 'block', type: 'keyword' }),
    snip('cout << ${} << endl;', { label: 'cout', detail: 'print a line', type: 'keyword' }),
    snip('int main() {\n\t${}\n\treturn 0;\n}', { label: 'main', detail: 'function', type: 'keyword' }),
    snip('#include <${iostream}>', { label: 'include', detail: '#include <…>', type: 'keyword' }),
  ],
  csharp: () => [
    snip('for (int ${i} = 0; ${i} < ${n}; ${i}++)\n{\n\t${}\n}', { label: 'for', detail: 'loop', type: 'keyword' }),
    snip('foreach (var ${item} in ${collection})\n{\n\t${}\n}', { label: 'foreach', detail: 'loop', type: 'keyword' }),
    snip('while (${condition})\n{\n\t${}\n}', { label: 'while', detail: 'loop', type: 'keyword' }),
    snip('if (${condition})\n{\n\t${}\n}', { label: 'if', detail: 'block', type: 'keyword' }),
    snip('Console.WriteLine(${});', { label: 'cw', detail: 'Console.WriteLine', type: 'keyword' }),
  ],
  vb: () => [
    snip('For ${i} = ${1} To ${n}\n\t${}\nNext', { label: 'For', detail: 'loop', type: 'keyword' }),
    snip('For Each ${item} In ${collection}\n\t${}\nNext', { label: 'For', detail: 'each', type: 'keyword' }),
    snip('While ${condition}\n\t${}\nEnd While', { label: 'While', detail: 'loop', type: 'keyword' }),
    snip('If ${condition} Then\n\t${}\nEnd If', { label: 'If', detail: 'block', type: 'keyword' }),
    snip('Sub ${Name}()\n\t${}\nEnd Sub', { label: 'Sub', detail: 'definition', type: 'keyword' }),
    snip('Function ${Name}() As ${Integer}\n\t${}\nEnd Function', { label: 'Function', detail: 'definition', type: 'keyword' }),
    snip('Console.WriteLine(${})', { label: 'cw', detail: 'Console.WriteLine', type: 'keyword' }),
  ],
};

const cache = new Map<LangId, { list: Completion[]; templates: Completion[] }>();
function tables(id: LangId) {
  let t = cache.get(id);
  if (!t) cache.set(id, (t = { list: LISTS[id]?.() ?? [], templates: TEMPLATES[id]?.() ?? [] }));
  return t;
}

/** The words already in the program, as variables (completeAnyWord leaves out the one being typed). */
async function documentWords(ctx: CompletionContext): Promise<Completion[]> {
  const r = await completeAnyWord(ctx);
  return r ? r.options.map((o) => ({ label: o.label, type: 'variable' })) : [];
}

export function basicSource(id: LangId): CompletionSource {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    if (inQuietPlace(ctx)) return null;
    const dot = ctx.matchBefore(/\.\w*/);
    const word = ctx.matchBefore(/\w+/);
    if (!dot && !word && !ctx.explicit) return null;
    const from = dot ? dot.from + 1 : (word?.from ?? ctx.pos);
    // A digit is a number being typed, not a name.
    if (!dot && word && /^\d/.test(word.text)) return null;
    const own = await documentWords(ctx);
    if (ctx.aborted) return null;
    if (dot) return own.length ? { from, options: own, validFor: /^\w*$/ } : null;
    const { list, templates } = tables(id);
    const lang = id === 'vb' ? [] : (await languageResults(ctx)).flatMap((r) => r.options);
    if (ctx.aborted) return null;
    // Templates keep their duplicates (two "for"s); everything else appears once.
    const plain = dedupe([...list, ...lang, ...own]).filter((o) => !templates.some((t) => t.label === o.label && o.type === 'keyword'));
    const options = [...templates, ...plain];
    return options.length ? { from, options, validFor: /^\w*$/ } : null;
  };
}
