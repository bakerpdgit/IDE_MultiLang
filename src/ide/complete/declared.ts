/**
 * Java and C++ suggestions after `x.` (and C++'s `x->`, `std::`), from declared types. No compiler
 * runs on the page for these languages, so the editor's own parse tree (lang-java, lang-cpp) says
 * what each variable was declared as, and a member table says what that type has:
 * javaMembers.json (scripts/JavaMembers.java, from a desktop JDK by reflection) or cppMembers.ts
 * (by hand). The program's own classes and structs are read from the tree too.
 *
 * What stands before the dot is followed as far as it can be: `list.get(0).`, `words[i].`,
 * `map.entrySet()` in a for-each, `auto x = v.front();`, generics substituted (`HashMap<String,
 * Integer>`'s `get` returns an Integer). A type that cannot be worked out leaves it to basic.ts.
 */
import type { Completion, CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';
import { h } from '../dom';
import { basicSource } from './basic';
import { chainBefore, inQuietPlace } from './common';
import { CPP_GLOBALS, CPP_MEMBERS, CPP_STD } from './cppMembers';

/** A type's members: [name, 'm' method | 'f' field, static, type, signature]. */
export type MemberTable = Record<string, { params: string[]; members: [string, 'm' | 'f', 0 | 1, string, string][] }>;

type Row = MemberTable[string]['members'][number];

export interface TypeRef {
  name: string;
  args: TypeRef[];
  /** Array dimensions (`int[][]` is 2). */
  dims: number;
}

/** A type as written (`std::vector<std::pair<int, string>>&`, `Map.Entry<K, V>[]`), or null. */
export function parseType(text: string): TypeRef | null {
  const t = text
    .replace(/\bstd::/g, '')
    .replace(/\b(?:const|volatile|final|struct|class|typename|unsigned|signed)\b/g, ' ')
    .replace(/\?\s*(?:extends|super)\s+/g, '')
    .replace(/[&*]/g, ' ')
    .trim();
  let i = 0;
  const read = (): TypeRef | null => {
    while (t[i] === ' ') i++;
    const name = /^(?:[\w$]+(?:\s*(?:\.|::)\s*[\w$]+)*|\?)/.exec(t.slice(i))?.[0];
    if (!name) return null;
    i += name.length;
    const ref: TypeRef = { name: name === '?' ? 'Object' : name.replace(/\s+/g, '').replace(/::/g, '.'), args: [], dims: 0 };
    while (t[i] === ' ') i++;
    if (t[i] === '<') {
      i++;
      for (;;) {
        const a = read();
        if (a) ref.args.push(a);
        while (t[i] === ' ') i++;
        if (t[i] === ',') i++;
        else break;
      }
      if (t[i] === '>') i++;
    }
    for (;;) {
      while (t[i] === ' ') i++;
      if (t[i] === '[' && t[i + 1] === ']') (ref.dims++, (i += 2));
      else break;
    }
    return ref;
  };
  return read();
}

export const typeText = (t: TypeRef): string => t.name + (t.args.length ? `<${t.args.map(typeText).join(', ')}>` : '') + '[]'.repeat(t.dims);

function substitute(t: TypeRef, map: Map<string, TypeRef>): TypeRef {
  const bound = !t.args.length ? map.get(t.name) : undefined;
  if (bound) return { ...bound, dims: bound.dims + t.dims };
  return { name: t.name, args: t.args.map((a) => substitute(a, map)), dims: t.dims };
}

/** A declaration's type: as written, or worked out from what it is given (`var x = …`, `for (auto x : …)`). */
type Declared = { type: string } | { value: string } | { each: string };

interface ClassInfo {
  from: number;
  to: number;
  rows: Row[];
}

interface Program {
  /** Every declaration of each name, in order. */
  vars: Map<string, { at: number; field: boolean; decl: Declared }[]>;
  classes: Map<string, ClassInfo>;
  /** Free functions (C++) and every class's methods (Java): what a call by name returns. */
  functions: Map<string, string>;
}

const JAVA_TYPES = new Set(['TypeName', 'GenericType', 'ArrayType', 'PrimitiveType', 'ScopedTypeName', 'var', 'void']);
const CPP_TYPES = new Set(['PrimitiveType', 'TypeIdentifier', 'TemplateType', 'ScopedTypeIdentifier', 'SizedTypeSpecifier', 'auto', 'QualifiedType']);

function children(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let c = node.firstChild; c; c = c.nextSibling) out.push(c);
  return out;
}

/** The first descendant named one of `names` (breadth first, not into bodies). */
function find(node: SyntaxNode, names: string[]): SyntaxNode | null {
  const queue = [node];
  while (queue.length) {
    const n = queue.shift()!;
    if (n !== node && names.includes(n.name)) return n;
    if (n === node || !/Body|Block|CompoundStatement|FieldDeclarationList/.test(n.name)) queue.push(...children(n));
  }
  return null;
}

function readProgram(state: EditorState, id: 'java' | 'cpp'): Program {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  const text = (n: SyntaxNode | null | undefined) => (n ? state.sliceDoc(n.from, n.to) : '');
  const prog: Program = { vars: new Map(), classes: new Map(), functions: new Map() };
  const declare = (name: string, at: number, decl: Declared, field = false) => {
    if (!name) return;
    const list = prog.vars.get(name) ?? [];
    list.push({ at, field, decl });
    prog.vars.set(name, list);
  };
  const types = id === 'java' ? JAVA_TYPES : CPP_TYPES;
  const typeOf = (n: SyntaxNode) => children(n).find((c) => types.has(c.name)) ?? null;

  tree.iterate({
    enter: (ref) => {
      const n = ref.node;
      if (id === 'java') {
        switch (n.name) {
          case 'ClassDeclaration':
          case 'RecordDeclaration':
          case 'InterfaceDeclaration':
          case 'EnumDeclaration': {
            const body = children(n).find((c) => /Body$/.test(c.name));
            const rows: Row[] = [];
            for (const m of body ? children(body) : []) {
              const st: 0 | 1 = /\bstatic\b/.test(text(children(m).find((c) => c.name === 'Modifiers'))) ? 1 : 0;
              if (m.name === 'FieldDeclaration' || m.name === 'ConstantDeclaration') {
                const type = text(typeOf(m));
                for (const d of children(m).filter((c) => c.name === 'VariableDeclarator')) {
                  const name = text(children(d).find((c) => c.name === 'Definition'));
                  rows.push([name, 'f', st || (m.name === 'ConstantDeclaration' ? 1 : 0), type, name]);
                }
              } else if (m.name === 'MethodDeclaration') {
                const name = text(children(m).find((c) => c.name === 'Definition'));
                const ret = text(typeOf(m)) || 'void';
                rows.push([name, 'm', st, ret, name + text(children(m).find((c) => c.name === 'FormalParameters'))]);
                if (!prog.functions.has(name)) prog.functions.set(name, ret);
              } else if (m.name === 'EnumBodyDeclarations') {
                // Enum constants come before this; they are `Definition`s of EnumConstant nodes.
              } else if (m.name === 'EnumConstant') {
                const name = text(children(m).find((c) => c.name === 'Definition'));
                rows.push([name, 'f', 1, text(children(n).find((c) => c.name === 'Definition')), name]);
              }
            }
            // A record's components are its accessors.
            if (n.name === 'RecordDeclaration') {
              for (const p of children(children(n).find((c) => c.name === 'FormalParameters') ?? n).filter((c) => c.name === 'FormalParameter')) {
                const name = text(children(p).find((c) => c.name === 'Definition'));
                rows.push([name, 'm', 0, text(typeOf(p)), `${name}()`]);
              }
            }
            prog.classes.set(text(children(n).find((c) => c.name === 'Definition')), { from: n.from, to: n.to, rows });
            break;
          }
          case 'VariableDeclarator': {
            const parent = n.parent;
            if (!parent) break;
            const type = typeOf(parent);
            const name = text(children(n).find((c) => c.name === 'Definition'));
            const field = parent.name === 'FieldDeclaration' || parent.name === 'ConstantDeclaration';
            if (type && text(type) === 'var') {
              const value = children(n).find((_, i, all) => i > 0 && all[i - 1]!.name === 'AssignOp');
              if (value) declare(name, n.from, { value: text(value) }, field);
            } else if (type) declare(name, n.from, { type: text(type) }, field);
            break;
          }
          case 'FormalParameter':
          case 'SpreadParameter': {
            const type = typeOf(n);
            const name = text(children(n).find((c) => c.name === 'Definition'));
            if (type) declare(name, n.from, { type: text(type) + (n.name === 'SpreadParameter' ? '[]' : '') });
            break;
          }
          case 'ForSpec': {
            const cs = children(n);
            const colon = cs.findIndex((c) => c.name === ':');
            if (colon < 0) break;
            const type = cs.find((c) => types.has(c.name));
            const name = text(cs.find((c) => c.name === 'Definition'));
            const range = text(cs[colon + 1]);
            declare(name, n.from, type && text(type) !== 'var' ? { type: text(type) } : { each: range });
            break;
          }
        }
        return;
      }
      // C++
      switch (n.name) {
        case 'StructSpecifier':
        case 'ClassSpecifier': {
          const list = children(n).find((c) => c.name === 'FieldDeclarationList');
          const name = text(children(n).find((c) => c.name === 'TypeIdentifier'));
          if (!list || !name) break;
          const rows: Row[] = [];
          for (const m of children(list)) {
            const st: 0 | 1 = /^\s*static\b/.test(text(m)) ? 1 : 0;
            const type = text(typeOf(m));
            const fn = find(m, ['FunctionDeclarator']);
            if (fn && (m.name === 'FieldDeclaration' || m.name === 'FunctionDefinition' || m.name === 'Declaration')) {
              const fname = text(children(fn).find((c) => c.name === 'FieldIdentifier' || c.name === 'Identifier'));
              if (fname && fname !== name) rows.push([fname, 'm', st, type || 'void', fname + text(children(fn).find((c) => c.name === 'ParameterList'))]);
            } else if (m.name === 'FieldDeclaration') {
              for (const c of children(m)) {
                const id = c.name === 'FieldIdentifier' ? c : find(c, ['FieldIdentifier']);
                if (id) rows.push([text(id), 'f', st, type + (c.name === 'PointerDeclarator' ? '*' : ''), text(id)]);
              }
            }
          }
          prog.classes.set(name, { from: n.from, to: n.to, rows });
          break;
        }
        case 'FunctionDefinition': {
          const fn = find(n, ['FunctionDeclarator']);
          const fname = text(fn && children(fn).find((c) => c.name === 'Identifier'));
          if (fname && !prog.functions.has(fname)) prog.functions.set(fname, text(typeOf(n)) || 'void');
          break;
        }
        case 'Declaration':
        case 'ParameterDeclaration':
        case 'OptionalParameterDeclaration': {
          const type = typeOf(n);
          if (!type) break;
          for (const c of children(n)) {
            if (c === type || c.name === 'FunctionDeclarator') continue;
            const id = c.name === 'Identifier' ? c : find(c, ['Identifier']);
            if (!id || ![c.name, id.parent?.name].some((p) => /^(Identifier|InitDeclarator|ReferenceDeclarator|PointerDeclarator|ArrayDeclarator)$/.test(p ?? ''))) continue;
            const name = text(id);
            if (type.name === 'auto') {
              const value = c.name === 'InitDeclarator' ? children(c).filter((x) => x !== id && x.name !== '=').pop() : null;
              if (value) declare(name, c.from, { value: text(value) });
            } else {
              declare(name, c.from, { type: text(type) + (c.name === 'ArrayDeclarator' ? '[]' : '') });
            }
          }
          break;
        }
        case 'ForRangeLoop': {
          const cs = children(n);
          const type = cs.find((c) => types.has(c.name));
          const di = cs.findIndex((c) => c.name === 'Identifier' || /Declarator$/.test(c.name));
          const decl = cs[di];
          const id = decl && (decl.name === 'Identifier' ? decl : find(decl, ['Identifier']));
          const range = cs[di + 1];
          if (id && range) declare(text(id), n.from, type && type.name !== 'auto' ? { type: text(type) } : { each: text(range) });
          break;
        }
      }
    },
  });
  return prog;
}

/** What a language needs to work out types. */
interface Lang {
  id: 'java' | 'cpp';
  table: MemberTable;
  globals: Record<string, string>;
  seps: string[];
}

interface Resolved {
  type: TypeRef;
  /** A class name rather than a value: only its static members. */
  isStatic: boolean;
}

function classOf(lang: Lang, prog: Program, name: string): { params: string[]; rows: Row[] } | null {
  const own = prog.classes.get(name);
  if (own) return { params: [], rows: own.rows };
  const lib = lang.table[name] ?? (lang.id === 'java' ? lang.table[`Map.${name}`] : undefined);
  return lib ? { params: lib.params, rows: lib.members } : null;
}

function bindings(lang: Lang, prog: Program, t: TypeRef): Map<string, TypeRef> {
  const params = classOf(lang, prog, t.name)?.params ?? [];
  return new Map(params.flatMap((p, i) => (t.args[i] ? [[p, t.args[i]!] as const] : [])));
}

/** The element a for-each over `t` gives, or `t[i]` reads. */
function elementOf(lang: Lang, t: TypeRef, index: boolean): TypeRef | null {
  if (t.dims > 0) return { ...t, dims: t.dims - 1 };
  if (t.name === 'string' || (lang.id === 'java' && t.name === 'String' && !index)) return { name: 'char', args: [], dims: 0 };
  if (/^(?:unordered_)?(?:multi)?map$/.test(t.name)) return index ? (t.args[1] ?? null) : { name: 'pair', args: t.args.slice(0, 2), dims: 0 };
  if (lang.id === 'java' && index) return null;
  return t.args.length === 1 ? t.args[0]! : null;
}

/** Split `a.b(x)[i]->c` into its head and links. */
function links(expr: string, seps: string[]): { head: string; rest: { name?: string; call?: boolean; index?: boolean }[] } | null {
  let i = 0;
  const e = expr.trim();
  const skip = (open: string, close: string) => {
    let depth = 0;
    for (; i < e.length; i++) {
      const c = e[i]!;
      if (c === '"' || c === "'") {
        for (i++; i < e.length && e[i] !== c; i++) if (e[i] === '\\') i++;
        continue;
      }
      if (c === open) depth++;
      else if (c === close && --depth === 0) return (i++, true);
    }
    return false;
  };
  let head = '';
  if (e[0] === '"' || e[0] === "'") {
    const q = e[0];
    for (i = 1; i < e.length && e[i] !== q; i++) if (e[i] === '\\') i++;
    head = e.slice(0, ++i);
  } else {
    const m = /^(?:new\s+[\w$.:]+(?:\s*<[^()]*>)?|[\w$]+(?:::[\w$]+)*)/.exec(e);
    if (!m) return null;
    head = m[0];
    i = m[0].length;
  }
  const rest: { name?: string; call?: boolean; index?: boolean }[] = [];
  while (i < e.length) {
    while (e[i] === ' ') i++;
    if (e[i] === '(') {
      if (!skip('(', ')')) return null;
      if (rest.length) rest[rest.length - 1]!.call = true;
      else head += '()';
      continue;
    }
    if (e[i] === '[') {
      if (!skip('[', ']')) return null;
      rest.push({ index: true });
      continue;
    }
    const sep = seps.find((s) => e.startsWith(s, i));
    if (!sep) return null;
    i += sep.length;
    const m = /^\s*([\w$]+)/.exec(e.slice(i));
    if (!m) return null;
    rest.push({ name: m[1]! });
    i += m[0].length;
  }
  return { head, rest };
}

/** The type of `expr` at `pos`, as far as it can be followed. */
function resolve(lang: Lang, prog: Program, expr: string, pos: number, depth = 0): Resolved | null {
  if (depth > 4) return null;
  const parsed = links(expr, lang.seps);
  if (!parsed) return null;
  let cur: Resolved | null = null;
  const head = parsed.head;
  if (/^["']/.test(head)) cur = lang.id === 'java' && head[0] === '"' ? { type: { name: 'String', args: [], dims: 0 }, isStatic: false } : null;
  else if (head.startsWith('new')) {
    const t = parseType(head.replace(/^new\s+/, ''));
    cur = t ? { type: t, isStatic: false } : null;
  } else if (head.endsWith('()')) {
    const ret = prog.functions.get(head.slice(0, -2));
    const t = ret ? parseType(ret) : null;
    cur = t ? { type: t, isStatic: false } : null;
  } else if (head === 'this') {
    const cls = [...prog.classes].find(([, c]) => c.from <= pos && pos <= c.to);
    cur = cls ? { type: { name: cls[0], args: [], dims: 0 }, isStatic: false } : null;
  } else {
    const decls = (prog.vars.get(head) ?? []).filter((d) => d.at < pos || d.field);
    const decl = decls.filter((d) => d.at < pos).pop() ?? decls.pop();
    if (decl) {
      const d = decl.decl;
      if ('type' in d) {
        const t = parseType(d.type);
        cur = t ? { type: t, isStatic: false } : null;
      } else if ('value' in d) {
        cur = resolve(lang, prog, d.value, decl.at, depth + 1);
        if (cur) cur = { ...cur, isStatic: false };
      } else {
        const range = resolve(lang, prog, d.each, decl.at, depth + 1);
        const el = range && elementOf(lang, range.type, false);
        cur = el ? { type: el, isStatic: false } : null;
      }
    } else if (lang.globals[head]) {
      cur = { type: parseType(lang.globals[head]!)!, isStatic: false };
    } else if (classOf(lang, prog, head.replace(/^std::/, ''))) {
      cur = { type: { name: head.replace(/^std::/, ''), args: [], dims: 0 }, isStatic: true };
    }
  }
  for (const link of parsed.rest) {
    if (!cur) return null;
    if (link.index) {
      const el = elementOf(lang, cur.type, true);
      cur = el ? { type: el, isStatic: false } : null;
      continue;
    }
    const row = membersOf(lang, prog, cur).find((r) => r[0] === link.name && (r[1] === 'm') === !!link.call);
    if (!row) {
      // Java's array length, or a nested class name (`Map.Entry`).
      if (cur.type.dims > 0 && link.name === 'length') cur = { type: { name: 'int', args: [], dims: 0 }, isStatic: false };
      else if (cur.isStatic && classOf(lang, prog, `${cur.type.name}.${link.name}`)) cur = { type: { name: `${cur.type.name}.${link.name}`, args: [], dims: 0 }, isStatic: true };
      else return null;
      continue;
    }
    const t = parseType(row[3]);
    cur = t ? { type: substitute(t, bindings(lang, prog, cur.type)), isStatic: false } : null;
  }
  return cur;
}

function membersOf(lang: Lang, prog: Program, r: Resolved): Row[] {
  if (lang.id === 'java' && r.type.dims > 0) return r.isStatic ? [] : [['length', 'f', 0, 'int', 'length']];
  if (r.type.dims > 0) return [];
  const cls = classOf(lang, prog, r.type.name);
  if (!cls) return [];
  // C++ lets `x.` reach static members too, but nobody writes it; `Type::` is the static side.
  return cls.rows.filter((row) => (r.isStatic ? row[2] === 1 : lang.id === 'cpp' || row[2] === 0));
}

/** The suggestions for a resolved value: each name once, its overloads' signatures on show. */
function options(lang: Lang, prog: Program, r: Resolved): Completion[] {
  const map = bindings(lang, prog, r.type);
  const show = (s: string) => s.replace(/\b[A-Z]\b/g, (p) => (map.get(p) ? typeText(map.get(p)!) : p));
  const groups = new Map<string, Row[]>();
  for (const row of membersOf(lang, prog, r)) groups.set(row[0], [...(groups.get(row[0]) ?? []), row]);
  return [...groups].map(([label, rows]) => ({
    label,
    type: rows[0]![1] === 'm' ? 'method' : 'property',
    detail: rows.length > 1 ? `+${rows.length - 1} overload${rows.length > 2 ? 's' : ''}` : show(rows[0]![3]),
    info: () =>
      h(
        'div',
        { class: 'cm-jedi-info' },
        h('div', { class: 'cm-jedi-sig' }, [...rows.slice(0, 6).map((row) => `${show(row[3])} ${show(row[4])}`), ...(rows.length > 6 ? [`(+${rows.length - 6} more)`] : [])].join('\n')),
      ),
  }));
}

let javaTable: Promise<MemberTable> | null = null;
/** The Java member list, a chunk of its own (about 100 KB): loaded the first time Java asks. */
function loadJava(): Promise<MemberTable> {
  javaTable ??= import('./javaMembers.json').then((m) => (m.default ?? m) as unknown as MemberTable);
  javaTable.catch(() => (javaTable = null));
  return javaTable;
}

/** The members after `x.` in this program, or null when the type cannot be worked out. */
export async function membersAt(state: EditorState, id: 'java' | 'cpp', end: number): Promise<Completion[] | null> {
  const doc = state.doc.toString();
  const lang: Lang =
    id === 'java' ? { id, table: await loadJava(), globals: {}, seps: ['.'] } : { id, table: CPP_MEMBERS, globals: CPP_GLOBALS, seps: ['->', '::', '.'] };
  const receiver = chainBefore(doc, end, lang.seps);
  if (!receiver || /^\d/.test(receiver)) return null;
  if (id === 'cpp' && receiver === 'std' && doc.startsWith('::', end)) return CPP_STD.map(([label, type]) => ({ label, type }));
  const prog = readProgram(state, id);
  const r = resolve(lang, prog, receiver, end);
  if (!r) return null;
  const list = options(lang, prog, r);
  return list.length ? list : null;
}

export function declaredSource(id: 'java' | 'cpp'): CompletionSource {
  const basic = basicSource(id);
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    if (inQuietPlace(ctx)) return null;
    const sep = ctx.matchBefore(id === 'cpp' ? /(?:\.|->|::)\w*/ : /\.\w*/);
    if (sep && !(id === 'cpp' && sep.text.startsWith('.') && ctx.state.sliceDoc(sep.from - 1, sep.from) === '-')) {
      const typed = sep.text.replace(/^(?:\.|->|::)/, '');
      const found = await membersAt(ctx.state, id, sep.from).catch(() => null);
      if (ctx.aborted) return null;
      if (found) return { from: sep.to - typed.length, options: found, validFor: /^\w*$/ };
    }
    return basic(ctx);
  };
}
