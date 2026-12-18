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
