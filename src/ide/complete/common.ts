/** Pieces every language's completion source shares. */
import { completeFromList, type Completion, type CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';

/**
 * Inside a string or a comment, where no suggestion helps. Lezer grammars name these String,
 * FormatString, StringLiteral, CharacterLiteral, TextBlock, LineComment...; the legacy modes (C#, VB)
 * name their tokens string and comment.
 */
export function inQuietPlace(ctx: CompletionContext): boolean {
  const name = syntaxTree(ctx.state).resolveInner(ctx.pos, -1).name;
  return /string|comment|char|textblock/i.test(name);
}

/**
 * The language package's own suggestions here (its languageData `autocomplete`). They have to be
 * asked for explicitly, because the editor's completion `override` replaces them.
 */
export async function languageResults(ctx: CompletionContext): Promise<CompletionResult[]> {
  const sources = ctx.state.languageDataAt<CompletionSource | readonly (string | Completion)[]>('autocomplete', ctx.pos);
  const results = await Promise.all(sources.map((s) => (typeof s === 'function' ? s(ctx) : completeFromList(s)(ctx))));
  return results.filter((r): r is CompletionResult => !!r && r.options.length > 0);
}

/** Options in order, the first of each label kept. */
export function dedupe(options: readonly Completion[]): Completion[] {
  const seen = new Set<string>();
  return options.filter((o) => !seen.has(o.label) && (seen.add(o.label), true));
}

/**
 * The text of what stands before `end` (where a `.`, `->` or `::` begins): a chain of names, calls
 * and indexes joined by `seps` (`words[0].split(" ")`), with brackets and strings kept whole. Empty
 * if there is none.
 */
export function chainBefore(text: string, end: number, seps: readonly string[]): string {
  let i = end;
  const close: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  for (;;) {
    while (i > 0 && /\s/.test(text[i - 1]!)) i--;
    const c = text[i - 1];
    if (c === undefined) break;
    if (c in close) {
      let depth = 0;
      let j = i - 1;
      for (; j >= 0; j--) {
        const ch = text[j]!;
        if (ch === '"' || ch === "'" || ch === '`') {
          const q = ch;
          for (j--; j >= 0 && !(text[j] === q && text[j - 1] !== '\\'); j--);
          continue;
        }
        if (ch in close) depth++;
        else if (ch === close[c]) depth--;
        if (depth === 0) break;
      }
      if (j < 0) break;
      i = j;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i - 2;
      while (j >= 0 && !(text[j] === c && text[j - 1] !== '\\')) j--;
      if (j < 0) break;
      i = j;
      break;
    } else if (/[\w$]/.test(c)) {
      while (i > 0 && /[\w$]/.test(text[i - 1]!)) i--;
    } else break;
    // Another link of the chain (`a.b`, `a?.b`), or a call or index on what came before.
    let k = i;
    while (k > 0 && /\s/.test(text[k - 1]!)) k--;
    const sep = seps.find((p) => text.endsWith(p, k) && text[k - p.length - 1] !== '.');
    if (sep) i = k - sep.length;
    else if (/[\w$)\]]/.test(text[i - 1] ?? '') && /[([]/.test(text[i] ?? '')) continue;
    else break;
  }
  return text.slice(i, end).trim();
}
