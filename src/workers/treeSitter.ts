/**
 * tree-sitter and a grammar, for a trace instrumenter, from public/runtimes/tree-sitter
 * (scripts/copy-runtimes.mjs). Loaded the first time a worker traces, and kept.
 */
import type { Tree } from 'web-tree-sitter';

export interface TraceParser {
  parse(text: string): Tree | null;
}

let parser: Promise<TraceParser> | null = null;

/** `grammar` is the file name (`tree-sitter-java.wasm`); a worker only ever loads one. */
export function loadTraceParser(base: string, grammar: string): Promise<TraceParser> {
  parser ??= (async () => {
    const dir = `${base}runtimes/tree-sitter/`;
    const { Parser, Language } = await import('web-tree-sitter');
    await Parser.init({ locateFile: (name: string) => dir + name });
    const p = new Parser();
    p.setLanguage(await Language.load(dir + grammar));
    return p;
  })();
  parser.catch(() => {
    parser = null;
  });
  return parser;
}
