/**
 * C# and VB suggestions from Roslyn itself (runtime/DotNetCoder.Runner/Completion.cs): after a dot,
 * what the thing before it really has (a string's methods, `Console.`'s, a List<int>'s, extension
 * methods included); otherwise the names in scope, with basic.ts's keywords and templates.
 *
 * Roslyn lives in the .NET run worker, so it is asked only while that worker is loaded and no
 * program is running (RunnerHost.complete); otherwise basic.ts answers alone. The signature for the
 * item on show is asked for separately, as only one is ever looked at.
 */
import type { Completion, CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete';
import { h } from '../dom';
import type { CompleteAsk, LangId } from '../runner/protocol';
import { basicSource } from './basic';
import { dedupe, inQuietPlace } from './common';

/** Asks the language's compiler (RunnerHost.complete): its JSON, or null when it cannot answer now. */
export type AskCompiler = (ask: CompleteAsk) => Promise<string | null>;

interface RoslynItems {
  member: boolean;
  items: { n: string; k: string; o: number }[];
}

/** How long typing must pause before Roslyn is asked (a list already open filters itself). */
const PAUSE_MS = 120;

function infoFor(ask: AskCompiler, lang: LangId, code: string, pos: number, name: string): () => Promise<Node | null> {
  return async () => {
    const json = await ask({ lang, code, pos, name });
    if (!json) return null;
    try {
      const { d } = JSON.parse(json) as { d: string };
      return d ? h('div', { class: 'cm-jedi-info' }, h('div', { class: 'cm-jedi-sig' }, d)) : null;
    } catch {
      return null;
    }
  };
}

export function dotnetSource(id: 'csharp' | 'vb', ask: AskCompiler): CompletionSource {
  const basic = basicSource(id);
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    if (inQuietPlace(ctx)) return null;
    const dot = ctx.matchBefore(/\.\w*/);
    const word = ctx.matchBefore(/\w+/);
    if (!dot && !word && !ctx.explicit) return null;
    if (!dot && word && /^\d/.test(word.text)) return null;
    if (!ctx.explicit) {
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      if (ctx.aborted) return null;
    }
    const code = ctx.state.doc.toString();
    const [json, fallback] = await Promise.all([ask({ lang: id, code, pos: ctx.pos }), basic(ctx)]);
    if (ctx.aborted) return null;
    let found: RoslynItems | null = null;
    try {
      found = json ? (JSON.parse(json) as RoslynItems) : null;
    } catch {
      found = null;
    }
    if (!found) return fallback;
    const from = dot ? dot.from + 1 : (word?.from ?? ctx.pos);
    const roslyn: Completion[] = found.items.map((i) => ({
      label: i.n,
      type: i.k,
      detail: i.o > 1 ? `+${i.o - 1} overload${i.o > 2 ? 's' : ''}` : undefined,
      // The program's own variables before the thousands of names in scope.
      boost: !found!.member && i.k === 'variable' ? 2 : undefined,
      info: infoFor(ask, id, code, ctx.pos, i.n),
    }));
    // After a dot Roslyn knows exactly what there is; elsewhere the templates and keywords join in.
    if (found.member) return roslyn.length ? { from, options: roslyn, validFor: /^\w*$/ } : null;
    const extra = fallback?.options ?? [];
    const templates = extra.filter((o) => typeof o.apply === 'function');
    const keywords = extra.filter((o) => o.type === 'keyword' && typeof o.apply !== 'function');
    const options = [...templates, ...dedupe([...roslyn, ...keywords])];
    return options.length ? { from, options, validFor: /^\w*$/ } : null;
  };
}
