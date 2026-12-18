/**
 * Which suggestions each language gets, as the editor's one completion extension:
 * - Python: Jedi in its own worker (jedi.ts, python.ts), lang-python's own until it is ready;
 * - JavaScript: lang-javascript's own (names in the program, keywords, snippets);
 * - Java, C++, C#, VB: keywords, common names, templates and the program's words (basic.ts).
 * Switched off, there are no suggestions at all, not even keywords (a competition may want that).
 */
import { autocompletion, type CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete';
import type { Extension } from '@codemirror/state';
import type { LangId } from '../runner/protocol';
import { basicSource } from './basic';
import { dedupe, inQuietPlace, languageResults } from './common';
import type { JediClient } from './jedi';
import { pythonSource } from './python';

/** The language package's own suggestions, unchanged (what basicSetup would have shown). */
const ownSource: CompletionSource = async (ctx: CompletionContext): Promise<CompletionResult | null> => {
  if (inQuietPlace(ctx)) return null;
  const results = await languageResults(ctx);
  if (!results.length || ctx.aborted) return null;
  const first = results[0]!;
  return results.length === 1 ? first : { from: first.from, options: dedupe(results.flatMap((r) => r.options)), validFor: first.validFor ?? /^\w*$/ };
};

export function sourceFor(id: LangId, jedi: JediClient): CompletionSource {
  if (id === 'python') return pythonSource(jedi);
  if (id === 'javascript') return ownSource;
  return basicSource(id);
}

/** The editor's completion extension for this language, or none at all when switched off. */
export function completionFor(id: LangId, on: boolean, jedi: JediClient): Extension {
  return autocompletion({ override: on ? [sourceFor(id, jedi)] : [] });
}
