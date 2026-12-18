/**
 * Which suggestions each language gets, as the editor's one completion extension:
 * - Python: Jedi in its own worker (jedi.ts, python.ts), lang-python's own until it is ready;
 * - JavaScript: lang-javascript's own, the worker's globals, and members after a dot (javascript.ts);
 * - C#, VB: Roslyn in the .NET run worker between runs (dotnet.ts), with basic.ts's keywords and templates;
 * - Java, C++: members after a dot from declared types (declared.ts); elsewhere keywords, common
 *   names, templates and the program's words (basic.ts).
 * Switched off, there are no suggestions at all, not even keywords (a competition may want that).
 */
import { autocompletion, type CompletionSource } from '@codemirror/autocomplete';
import type { Extension } from '@codemirror/state';
import type { LangId } from '../runner/protocol';
import { basicSource } from './basic';
import { declaredSource } from './declared';
import { dotnetSource, type AskCompiler } from './dotnet';
import { javascriptSource } from './javascript';
import type { JediClient } from './jedi';
import { pythonSource } from './python';

/** What the smarter sources ask: Jedi for Python, the run worker's compiler for C# and VB. */
export interface Helpers {
  jedi: JediClient;
  compiler: AskCompiler;
}

export function sourceFor(id: LangId, helpers: Helpers): CompletionSource {
  if (id === 'python') return pythonSource(helpers.jedi);
  if (id === 'javascript') return javascriptSource;
  if (id === 'csharp' || id === 'vb') return dotnetSource(id, helpers.compiler);
  if (id === 'java' || id === 'cpp') return declaredSource(id);
  return basicSource(id);
}

/** The editor's completion extension for this language, or none at all when switched off. */
export function completionFor(id: LangId, on: boolean, helpers: Helpers): Extension {
  return autocompletion({ override: on ? [sourceFor(id, helpers)] : [] });
}
