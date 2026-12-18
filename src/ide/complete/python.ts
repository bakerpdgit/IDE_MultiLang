/**
 * Python suggestions: Jedi (jedi.ts) for what a name or `x.` can be, with lang-python's own
 * suggestions (names in the program, keywords, built-ins, templates such as "for … in …") until
 * Jedi is ready, or for good if it cannot load. Ported from miniboard's web/src/code/complete.ts.
 */
import type { Completion, CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete';
import { h } from '../dom';
import { dedupe, inQuietPlace, languageResults } from './common';
import type { JediClient } from './jedi';
import type { JediInfo, JediItem } from './wire';

/** CodeMirror's icon for each of Jedi's kinds. */
const TYPES: Record<string, string> = {
  module: 'namespace',
  class: 'class',
  function: 'function',
  instance: 'variable',
  param: 'variable',
  statement: 'variable',
  property: 'property',
  keyword: 'keyword',
  path: 'text',
};

function infoFor(jedi: JediClient, code: string, line: number, column: number, name: string): () => Promise<Node | null> {
  return async () => {
    const r = (await jedi.ask({ kind: 'describe', code, line, column, name })) as JediInfo | null;
    if (!r || (!r.detail && !r.doc)) return null;
    return h('div', { class: 'cm-jedi-info' }, r.detail ? h('div', { class: 'cm-jedi-sig' }, r.detail) : null, r.doc ? h('div', { class: 'cm-jedi-doc' }, r.doc) : null);
  };
}

export function pythonSource(jedi: JediClient): CompletionSource {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    jedi.startSoon();
    if (inQuietPlace(ctx)) return null;
    const dot = ctx.matchBefore(/\.\w*/);
    const word = ctx.matchBefore(/\w+/);
    if (!dot && !word && !ctx.explicit) return null;
    const from = dot ? dot.from + 1 : (word?.from ?? ctx.pos);
    const line = ctx.state.doc.lineAt(ctx.pos);
    const code = ctx.state.doc.toString();
    const column = ctx.pos - line.from;
    const [lang, found] = await Promise.all([dot ? Promise.resolve([]) : languageResults(ctx), jedi.ask({ kind: 'complete', code, line: line.number, column })]);
    if (ctx.aborted) return null;
    const items = Array.isArray(found) ? (found as JediItem[]) : null;
    if (!items) {
      // Jedi is not ready (or cannot help): the language's own, as CodeMirror would show them.
      if (!lang.length) return null;
      return { from: lang[0]!.from, options: dedupe(lang.flatMap((r) => r.options)), validFor: /^\w*$/ };
    }
    // Jedi's, plus the language's templates ("for … in …": Tab takes the word, Enter the template).
    const templates = lang.flatMap((r) => r.options).filter((o) => typeof o.apply === 'function');
    const taken = new Set(templates.map((t) => t.label));
    const options: Completion[] = items
      .filter((i) => !taken.has(i.name))
      .map((i) => ({ label: i.name, type: TYPES[i.kind] ?? 'variable', info: infoFor(jedi, code, line.number, column, i.name) }));
    options.push(...templates);
    return options.length ? { from, options, validFor: /^\w*$/ } : null;
  };
}
