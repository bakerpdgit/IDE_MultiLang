/**
 * JavaScript suggestions: lang-javascript's own (the program's names, keywords, snippets), the
 * globals the JS worker gives a program (console, require, input…), and after a dot the members of
 * what is before it, worked out without types:
 * - a global by name (`Math.`, `JSON.`, `console.`, `process.`), or a variable holding a module
 *   (`const fs = require('fs')`);
 * - a value whose kind shows: a string, array or number literal, `new Map()`, a call whose result is
 *   known (`.split(…)` is an array, `.join(…)` a string, `readFileSync(…, 'utf8')` a string);
 * - a variable declared as one of those (`let words = line.split(' ')`), followed one step back.
 * Anything else gets the property names the program already uses. Built-in members are read from
 * this browser's own prototypes, which are the worker's too.
 */
import type { Completion, CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete';
import { dedupe, inQuietPlace, languageResults } from './common';

type Kind = 'string' | 'array' | 'number' | 'map' | 'set' | 'date' | 'object' | `global:${string}` | `module:${string}`;

/** Members a value of each kind has: names and whether each is called. */
type Members = [name: string, call: boolean][];

const HIDDEN = new Set([
  'constructor', 'caller', 'callee', 'arguments', 'toLocaleString', 'valueOf', 'propertyIsEnumerable', 'isPrototypeOf',
  // String's HTML methods and other relics nobody should be offered.
  'anchor', 'big', 'blink', 'bold', 'fixed', 'fontcolor', 'fontsize', 'italics', 'link', 'small', 'strike', 'sub', 'sup', 'substr', 'trimLeft', 'trimRight',
]);

function own(obj: object, statics = false): Members {
  const out: Members = [];
  for (const name of Object.getOwnPropertyNames(obj)) {
    if (name.startsWith('_') || HIDDEN.has(name) || (statics && ['length', 'name', 'prototype'].includes(name))) continue;
    const d = Object.getOwnPropertyDescriptor(obj, name);
    out.push([name, !!d && !d.get && typeof d.value === 'function']);
  }
  return out;
}

const list = (names: string, call: boolean): Members => names.split(/\s+/).filter(Boolean).map((n) => [n, call]);

/** The worker's own objects (src/workers/js.worker.ts): only what it really provides. */
const WORKER: Record<string, () => Members> = {
  'global:console': () => list('log info debug error warn table dir', true),
  'global:process': () => [...list('argv env platform version versions exitCode stdout stderr stdin', false), ...list('exit nextTick hrtime memoryUsage cwd on', true)],
  'module:fs': () => [...list('readFileSync writeFileSync appendFileSync existsSync unlinkSync readdirSync mkdirSync statSync readFile writeFile', true), ['promises', false]],
  'module:readline': () => list('createInterface', true),
  'module:path': () => [['sep', false], ...list('join resolve basename dirname extname', true)],
};

const BUILT_IN: Record<string, () => Members> = {
  string: () => [...own(String.prototype), ['length', false]],
  array: () => [...own(Array.prototype), ['length', false]],
  number: () => own(Number.prototype),
  map: () => own(Map.prototype),
  set: () => own(Set.prototype),
  date: () => own(Date.prototype),
  object: () => own(Object.prototype),
  'global:Math': () => own(Math),
  'global:JSON': () => own(JSON),
  'global:Object': () => own(Object, true),
  'global:Array': () => own(Array, true),
  'global:Number': () => own(Number, true),
  'global:String': () => own(String, true),
  'global:Promise': () => own(Promise, true),
  'global:Date': () => own(Date, true),
};

const cache = new Map<string, Completion[]>();
function membersOf(kind: Kind): Completion[] | null {
  let c = cache.get(kind);
  if (!c) {
    const make = WORKER[kind] ?? BUILT_IN[kind];
    if (!make) return null;
    c = dedupe(make().map(([label, call]) => ({ label, type: call ? 'method' : 'property' }))).sort((a, b) => a.label.localeCompare(b.label));
    cache.set(kind, c);
  }
  return c;
}

/** Names a program uses without declaring them: the worker's, and the language's own. */
const GLOBALS: Completion[] = [
  ...['console', 'Math', 'JSON', 'Object', 'Array', 'Number', 'String', 'Map', 'Set', 'Date', 'Promise', 'process', 'Infinity', 'NaN'].map((label) => ({ label, type: 'namespace' })),
  ...['require', 'input', 'prompt', 'parseInt', 'parseFloat', 'isNaN', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'].map((label) => ({ label, type: 'function' })),
];

const MODULE = /^require\s*\(\s*['"`](?:node:)?(\w+)(?:\/promises)?['"`]\s*\)$/;

/** Whose result a call returns: the method (or function) before its brackets. */
const RETURNS: Record<string, Kind> = {
  split: 'array', map: 'array', filter: 'array', slice: 'array', concat: 'array', sort: 'array', reverse: 'array', keys: 'array', values: 'array', entries: 'array',
  flat: 'array', flatMap: 'array', fill: 'array', from: 'array', of: 'array', toSorted: 'array', toReversed: 'array', match: 'array', readdirSync: 'array', splice: 'array',
  join: 'string', toUpperCase: 'string', toLowerCase: 'string', trim: 'string', trimStart: 'string', trimEnd: 'string', replace: 'string', replaceAll: 'string',
  padStart: 'string', padEnd: 'string', repeat: 'string', substring: 'string', toString: 'string' as Kind, toFixed: 'string', String: 'string', readFileSync: 'string',
  charAt: 'string', stringify: 'string', input: 'string', prompt: 'string', toLocaleString: 'string' as Kind,
  Number: 'number', parseInt: 'number', parseFloat: 'number', indexOf: 'number', lastIndexOf: 'number', findIndex: 'number', charCodeAt: 'number',
  round: 'number', floor: 'number', ceil: 'number', abs: 'number', sqrt: 'number', random: 'number', max: 'number', min: 'number', pow: 'number', push: 'number', getTime: 'number', now: 'number',
};

/**
 * The text of what stands before the dot at `dot`: a chain of names, calls and indexes
 * (`words[0].split(" ")`), with brackets and strings kept whole. Empty if there is none.
 */
export function receiverBefore(text: string, dot: number): string {
  let i = dot;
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
    if (text[k - 1] === '.' && text[k - 2] !== '.') i = text[k - 2] === '?' ? k - 2 : k - 1;
    else if (/[\w$)\]]/.test(text[i - 1] ?? '') && /[([]/.test(text[i] ?? '')) continue;
    else break;
    if (text[i - 1] === '?') i--;
  }
  return text.slice(i, dot).trim();
}

/** What kind of value `expr` is, as far as can be told; `doc` is the program, for variables. */
export function kindOf(expr: string, doc: string, depth = 0): Kind | null {
  const e = expr.trim();
  if (!e) return null;
  const mod = MODULE.exec(e);
  if (mod) return `module:${mod[1]}`;
  if (/^(['"`])[\s\S]*\1$/.test(e)) return 'string';
  if (/^\[[\s\S]*\]$/.test(e)) return 'array';
  if (/^\(\s*-?[\d.]+\s*\)$/.test(e)) return 'number';
  if (/^\{[\s\S]*\}$/.test(e)) return 'object';
  const ctor = /^new\s+(Map|Set|Date|Array|String|Number)\b/.exec(e);
  if (ctor) return ({ Map: 'map', Set: 'set', Date: 'date', Array: 'array', String: 'string', Number: 'number' } as const)[ctor[1] as 'Map'];
  if (/(^|\.)length$/.test(e)) return 'number';
  // A call: what its method returns.
  const call = /(?:^|\.)([\w$]+)\s*\([^()]*(?:\([^()]*\)[^()]*)*\)$/.exec(e);
  if (call) {
    if (call[1] === 'readFileSync' && !/['"`]utf-?8['"`]|encoding/i.test(e)) return null;
    return RETURNS[call[1]!] ?? null;
  }
  if (/\[[^\]]*\]$/.test(e)) return null;
  if (!/^[\w$]+$/.test(e)) return null;
  if (BUILT_IN[`global:${e}`] || WORKER[`global:${e}`]) return `global:${e}` as Kind;
  if (depth > 2) return null;
  // A variable: what it was declared as (the last declaration, in a program this short).
  const decl = new RegExp(`(?:let|const|var)\\s+${e.replace(/\$/g, '\\$')}\\s*=\\s*([^;\\n]+)`, 'g');
  let last: string | null = null;
  for (const m of doc.matchAll(decl)) last = m[1]!;
  return last ? kindOf(last.replace(/[,;]\s*$/, ''), doc, depth + 1) : null;
}

/** The names this program already puts after a dot: a fair guess at what an unknown value has. */
function propertyNames(doc: string, except: string): Completion[] {
  const seen = new Set<string>();
  for (const m of doc.matchAll(/\.([A-Za-z_$][\w$]*)/g)) if (m[1] !== except) seen.add(m[1]!);
  return [...seen].map((label) => ({ label, type: 'property' }));
}

export const javascriptSource: CompletionSource = async (ctx: CompletionContext): Promise<CompletionResult | null> => {
  if (inQuietPlace(ctx)) return null;
  const dot = ctx.matchBefore(/\.[\w$]*/);
  if (dot && ctx.state.sliceDoc(dot.from - 1, dot.from) !== '.') {
    const doc = ctx.state.doc.toString();
    const receiver = receiverBefore(doc, doc[dot.from - 1] === '?' ? dot.from - 1 : dot.from);
    // `1.5`: a number being typed.
    if (!receiver || /^\d+$/.test(receiver)) return null;
    const kind = kindOf(receiver, doc);
    const typed = dot.text.slice(1);
    const options = (kind && membersOf(kind)) || propertyNames(doc, typed);
    return options.length ? { from: dot.from + 1, options, validFor: /^[\w$]*$/ } : null;
  }
  const results = await languageResults(ctx);
  if (ctx.aborted) return null;
  const word = ctx.matchBefore(/[\w$]+/);
  if (!word && !ctx.explicit && !results.length) return null;
  if (word && /^\d/.test(word.text)) return null;
  const from = results[0]?.from ?? word?.from ?? ctx.pos;
  const options = dedupe([...results.flatMap((r) => r.options), ...GLOBALS]);
  return options.length ? { from, options, validFor: /^[\w$]*$/ } : null;
};
