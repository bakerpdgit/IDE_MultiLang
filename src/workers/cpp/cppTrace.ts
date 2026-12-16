/**
 * Trace for C++: the student's source is parsed with tree-sitter and calls into a recorder (the
 * header below, namespace `__mc`) are spliced into the text, every one on the line it belongs to.
 * The header goes before the program, followed by `#line 1 "main.cpp"`, so Clang's line numbers
 * (and the trace's) stay the student's own.
 *
 * - each function and block lambda: `__mc::__F __mc_f("name");` first in its body, which keeps the
 *   recorder's call stack for as long as the body runs;
 * - before each statement: `__mc::__l(LINE, "x,v", x, v);` with the function's own parameters and
 *   the locals that are in scope and surely hold a value there (anything declared with a value or of
 *   a class type; a plain `int n;` only once a later statement has mentioned it, as `cin >> n;`
 *   does), plus `*this` in a member function. The recorder keeps their addresses, so a caller's
 *   variables are read afresh at every step and a change through a reference shows;
 * - each `return e;`: `return __mc::__r(LINE, e);` in a function with a declared type, or
 *   `__mc::__rv(LINE, x);` before `return x;` (which keeps the implicit move);
 * - a return step with no value, `__mc::__x(…)` with the same variables as `__l`, before each bare
 *   `return;` and at the end of each body (on its closing brace's line), so a function that falls
 *   off its end (`main` without `return 0;` included) shows its last line's output and changes;
 * - each class and struct: a public `__mc_fields` listing its non-static fields, so the recorder
 *   can show an object;
 * - the program's global variables (declared at the top level): registered after the program by
 *   `static const int __mc_g = __mc::__globals("a,b", ::a, ::b);`, which runs after their own
 *   initializers and before main, so every step shows a "Globals" frame with them;
 * - a single statement where a block could be (`if (a) b;`) gets braces, so it can be preceded.
 *
 * Everything spliced in uses names starting `__`, which a student's macros (`#define F first`) do
 * not reach. Anything this gets wrong shows up as a compile error in the traced source, and the
 * worker then runs the program untraced with a note (see cpp.worker.ts). The recorder writes each
 * step to stderr as `\x02T` + JSON + newline; `TraceStream` takes those back out.
 */
import type { Node, Tree } from 'web-tree-sitter';

export interface CppTraceParser {
  parse(text: string): Tree | null;
}

interface Var {
  name: string;
  /** What to pass: the name, or `*this`. */
  expr: string;
  assigned: boolean;
}

interface Scope {
  vars: Map<string, Var>;
  /** Names mentioned by a statement earlier in this block (so `cin >> n;` gives n a value). */
  assigned: Set<string>;
  /** A function's outermost scope: nothing outside it is visible. */
  fn: boolean;
}

interface Insert {
  at: number;
  text: string;
  seq: number;
}

interface FnContext {
  /** `wrap`: a declared return type, so `return e;` can go through `__r`. `note`: only `return x;`. */
  returns: 'wrap' | 'note' | 'none';
}

/** Statements that get a step before them. */
const TRACED = new Set([
  'declaration',
  'expression_statement',
  'if_statement',
  'while_statement',
  'for_statement',
  'for_range_loop',
  'do_statement',
  'return_statement',
  'break_statement',
  'continue_statement',
  'switch_statement',
  'goto_statement',
]);

const CLASS_LIKE = new Set(['class_specifier', 'struct_specifier']);
const PRIMITIVE_TYPES = new Set(['primitive_type', 'sized_type_specifier']);

/**
 * The traced source, or a reason it cannot be traced. The result has the same number of lines as
 * the input, each holding the same code; `tracedProgram` puts the recorder in front of it.
 */
export function instrumentCpp(code: string, parser: CppTraceParser): { code: string; globals: string[] } | { reason: string } {
  const tree = parser.parse(code);
  if (!tree) return { reason: 'the program could not be read' };
  try {
    if (tree.rootNode.hasError) return { reason: 'the program has a syntax error' };
    return { code: new CppInstrumenter(code, tree.rootNode).run(), globals: globalNames(tree.rootNode) };
  } finally {
    tree.delete();
  }
}

export interface TraceOptions {
  /** Lines with a breakpoint: recording starts at the first one reached. */
  breakpoints?: number[];
  /** The program's global variables, from instrumentCpp. */
  globals?: string[];
}

/** The whole program to compile: the recorder, then the instrumented source on its own lines. */
export function tracedProgram(instrumented: string, maxSteps: number, opts: TraceOptions = {}): string {
  const globals = opts.globals ?? [];
  const register = globals.length ? `static const int __mc_g = __mc::__globals("${globals.join(',')}"${globals.map((g) => `, ::${g}`).join('')});\n` : '';
  return `${traceHeader(maxSteps, opts.breakpoints ?? [], globals.length > 0)}\n#line 1 "main.cpp"\n${instrumented}\n${register}${TRACE_FOOTER}`;
}

/** Variables declared at the top level of the program (not extern, not functions). */
function globalNames(root: Node): string[] {
  const names: string[] = [];
  for (const d of root.namedChildren) {
    if (d?.type !== 'declaration') continue;
    if (d.namedChildren.some((c) => c?.type === 'storage_class_specifier' && c.text === 'extern')) continue;
    for (const decl of d.childrenForFieldName('declarator')) {
      if (!decl || hasFunctionDeclarator(decl)) continue;
      for (const n of declaredNames(decl)) if (!n.startsWith('__') && !names.includes(n)) names.push(n);
    }
  }
  return names;
}

class CppInstrumenter {
  private readonly inserts: Insert[] = [];
  private seq = 0;
  private readonly scopes: Scope[] = [];
  /** Every class and struct the program defines. */
  private readonly userClasses = new Set<string>();
  /** `Class::name` for every static member function, so an out-of-class definition gets no `this`. */
  private readonly statics = new Set<string>();

  constructor(
    private readonly code: string,
    private readonly root: Node,
  ) {}

  run(): string {
    for (const n of this.root.descendantsOfType([...CLASS_LIKE])) {
      const name = n?.childForFieldName('name');
      const body = n?.childForFieldName('body');
      if (!n || !name || !body) continue;
      const cls = baseName(name.text);
      this.userClasses.add(cls);
      for (const m of body.namedChildren) {
        if (!m || !isStatic(m)) continue;
        const fn = functionDeclarator(m.type === 'template_declaration' ? null : m.childForFieldName('declarator'));
        const fname = fn?.childForFieldName('declarator')?.text;
        if (fname) this.statics.add(`${cls}::${fname}`);
      }
    }
    this.visit(this.root);
    const sorted = [...this.inserts].sort((a, b) => a.at - b.at || a.seq - b.seq);
    let out = '';
    let pos = 0;
    for (const ins of sorted) {
      out += this.code.slice(pos, ins.at) + ins.text;
      pos = ins.at;
    }
    return out + this.code.slice(pos);
  }

  private insert(at: number, text: string): void {
    this.inserts.push({ at, text, seq: this.seq++ });
  }

  // ── Walking ────────────────────────────────────────────────────────────────

  /** Outside any function: look for functions, classes and lambdas. */
  private visit(node: Node): void {
    switch (node.type) {
      case 'function_definition':
        this.fn(node, null);
        return;
      case 'class_specifier':
      case 'struct_specifier':
      case 'union_specifier':
        this.classDef(node);
        return;
      case 'lambda_expression':
        this.lambda(node);
        return;
      default:
        for (const c of node.namedChildren) if (c) this.visit(c);
    }
  }

  /** A function definition. `inClass` names the class whose body it is written in. */
  private fn(node: Node, inClass: { name: string | null; isStatic: boolean } | null): void {
    const body = node.childForFieldName('body');
    const declarator = node.childForFieldName('declarator');
    const fdecl = functionDeclarator(declarator);
    // `= default`, a function-try-block, or a constexpr function (which may be needed at compile time).
    if (!body || body.type !== 'compound_statement' || !fdecl || isConstexpr(node)) {
      for (const c of node.namedChildren) if (c && c !== body) this.visit(c);
      return;
    }
    const nameNode = fdecl.childForFieldName('declarator');
    const name = (nameNode?.text ?? 'function').replace(/\s+/g, ' ');
    const type = node.childForFieldName('type');
    const indirect = declarator !== fdecl;
    let returns: FnContext['returns'];
    if (!type) returns = 'none';
    else if (type.text === 'void' && !indirect) returns = 'none';
    else if (type.type === 'placeholder_type_specifier') returns = 'note';
    else returns = 'wrap';

    let hasThis = false;
    if (inClass) hasThis = !inClass.isStatic && !isFriend(node);
    else if (nameNode?.type === 'qualified_identifier') {
      const scope = nameNode.childForFieldName('scope');
      const cls = scope ? baseName(scope.text.split('::').pop() ?? '') : '';
      const member = nameNode.childForFieldName('name')?.text ?? '';
      hasThis = this.userClasses.has(cls) && !this.statics.has(`${cls}::${member}`);
    }

    this.scopes.push({ vars: new Map(), assigned: new Set(), fn: true });
    if (hasThis) this.declare('this', '*this', true);
    // main's argc and argv: there are never any arguments here.
    if (!(name === 'main' && !inClass)) this.parameters(fdecl.childForFieldName('parameters'));
    this.insert(body.startIndex + 1, ` __mc::__F __mc_f(${JSON.stringify(name)});`);
    this.statements(body.namedChildren.filter((c): c is Node => !!c), { returns }, false);
    this.insert(body.endIndex - 1, this.step(body.endPosition.row + 1, '__x'));
    this.scopes.pop();
  }

  private lambda(node: Node): void {
    const body = node.childForFieldName('body');
    if (!body || body.type !== 'compound_statement') return;
    this.scopes.push({ vars: new Map(), assigned: new Set(), fn: true });
    const decl = node.childForFieldName('declarator');
    this.parameters(decl?.childForFieldName('parameters') ?? null);
    this.insert(body.startIndex + 1, ` __mc::__F __mc_f("lambda");`);
    // A lambda's type is deduced, and may be void: only `return x;` is noted.
    this.statements(body.namedChildren.filter((c): c is Node => !!c), { returns: 'note' }, false);
    this.insert(body.endIndex - 1, this.step(body.endPosition.row + 1, '__x'));
    this.scopes.pop();
  }

  private parameters(params: Node | null): void {
    for (const p of params?.namedChildren ?? []) {
      if (p?.type !== 'parameter_declaration' && p?.type !== 'optional_parameter_declaration') continue;
      const d = p.childForFieldName('declarator');
      for (const name of d ? declaredNames(d) : []) this.declare(name, name, true);
    }
  }

  /** A list of statements in its own scope; `scoped` false means the caller pushed it. */
  private statements(list: Node[], fn: FnContext, scoped = true): void {
    if (scoped) this.scopes.push({ vars: new Map(), assigned: new Set(), fn: false });
    for (const s of list) this.traced(s, fn);
    if (scoped) this.scopes.pop();
  }

  /** One statement of a list: a step before it, then what is inside it. */
  private traced(s: Node, fn: FnContext): void {
    if (s.type === 'labeled_statement') {
      // A goto lands on the label, so the step goes after it.
      const inner = s.namedChildren.filter((c): c is Node => !!c && c.type !== 'statement_identifier').pop();
      if (inner) this.traced(inner, fn);
      return;
    }
    if (TRACED.has(s.type)) this.insert(s.startIndex, this.step(s));
    this.statement(s, fn);
    this.after(s);
  }

  /** One statement: its nested blocks, functions and classes. */
  private statement(s: Node, fn: FnContext): void {
    switch (s.type) {
      case 'compound_statement':
        this.statements(s.namedChildren.filter((c): c is Node => !!c), fn);
        return;
      case 'return_statement': {
        const value = s.namedChildren.find((c) => c && c.type !== 'comment');
        if (!value) {
          this.insert(s.startIndex, this.step(row(s), '__x'));
          return;
        }
        this.expression(value);
        if (value.type === 'identifier') {
          this.insert(s.startIndex, `__mc::__rv(${row(s)}, ${value.text}); `);
        } else if (fn.returns === 'wrap' && value.type !== 'initializer_list') {
          this.insert(value.startIndex, `__mc::__r(${row(s)}, `);
          this.insert(value.endIndex, ')');
        }
        return;
      }
      case 'if_statement': {
        this.condition(s.childForFieldName('condition'));
        this.embedded(s.childForFieldName('consequence'), fn);
        const alt = s.childForFieldName('alternative');
        if (alt) this.embedded(alt.namedChildren.find((c) => c && c.type !== 'comment') ?? null, fn);
        return;
      }
      case 'while_statement':
        this.condition(s.childForFieldName('condition'));
        this.embedded(s.childForFieldName('body'), fn);
        return;
      case 'do_statement':
        this.embedded(s.childForFieldName('body'), fn);
        this.condition(s.childForFieldName('condition'));
        return;
      case 'for_statement': {
        this.scopes.push({ vars: new Map(), assigned: new Set(), fn: false });
        const init = s.childForFieldName('initializer');
        if (init) {
          this.expression(init);
          if (init.type === 'declaration') this.declareLocals(init);
          else this.mention(init);
        }
        this.condition(s.childForFieldName('condition'));
        this.condition(s.childForFieldName('update'));
        this.embedded(s.childForFieldName('body'), fn);
        this.scopes.pop();
        return;
      }
      case 'for_range_loop': {
        this.condition(s.childForFieldName('right'));
        this.scopes.push({ vars: new Map(), assigned: new Set(), fn: false });
        const d = s.childForFieldName('declarator');
        for (const name of d ? declaredNames(d) : []) this.declare(name, name, true);
        this.embedded(s.childForFieldName('body'), fn);
        this.scopes.pop();
        return;
      }
      case 'switch_statement': {
        this.condition(s.childForFieldName('condition'));
        const body = s.childForFieldName('body');
        this.scopes.push({ vars: new Map(), assigned: new Set(), fn: false });
        for (const c of body?.namedChildren ?? []) {
          if (!c) continue;
          if (c.type !== 'case_statement') {
            this.traced(c, fn);
            continue;
          }
          // A case's declarations are left uninitialised when another case is jumped to, so each
          // case shows only its own.
          const value = c.childForFieldName('value');
          if (value) this.expression(value);
          this.statements(c.namedChildren.filter((x): x is Node => !!x && x.id !== value?.id), fn);
        }
        this.scopes.pop();
        return;
      }
      default:
        // A declaration or an expression: look inside it for lambdas and local classes.
        this.expression(s);
    }
  }

  /** A condition (or loop update): lambdas inside it, and the names it mentions. */
  private condition(node: Node | null): void {
    if (!node) return;
    this.expression(node);
    this.mention(node);
  }

  /** Expressions can hold lambdas and (in a declaration) local classes. */
  private expression(node: Node): void {
    if (node.type === 'lambda_expression') {
      this.lambda(node);
      return;
    }
    if (CLASS_LIKE.has(node.type) || node.type === 'union_specifier') {
      this.classDef(node);
      return;
    }
    for (const c of node.namedChildren) if (c) this.expression(c);
  }

  /** The body of an if or a loop: a block as it is, a single statement given braces. */
  private embedded(body: Node | null, fn: FnContext): void {
    if (!body) return;
    if (body.type === 'compound_statement') {
      this.statement(body, fn);
      return;
    }
    if (!TRACED.has(body.type)) {
      this.expression(body);
      return;
    }
    this.insert(body.startIndex, `{ ${this.step(body)}`);
    this.scopes.push({ vars: new Map(), assigned: new Set(), fn: false });
    this.statement(body, fn);
    this.scopes.pop();
    this.insert(body.endIndex, ' }');
  }

  /** What a statement adds to the names visible after it. */
  private after(s: Node): void {
    if (s.type === 'declaration') this.declareLocals(s);
    else this.mention(s);
  }

  /** Every name a statement mentions counts as holding a value afterwards (`cin >> n;`). */
  private mention(node: Node): void {
    const scope = this.scopes[this.scopes.length - 1];
    if (!scope) return;
    if (node.type === 'identifier') scope.assigned.add(node.text);
    for (const id of node.descendantsOfType('identifier')) if (id) scope.assigned.add(id.text);
  }

  private declareLocals(decl: Node): void {
    // Names in the initialisers (`int b = a;`) have been read, so they hold values.
    this.mention(decl);
    const type = decl.childForFieldName('type');
    const scalar = !!type && PRIMITIVE_TYPES.has(type.type);
    for (const d of decl.childrenForFieldName('declarator')) {
      if (!d || hasFunctionDeclarator(d)) continue;
      const initialised = d.type === 'init_declarator';
      const inner = initialised ? d.childForFieldName('declarator') : d;
      const pointer = !!inner && hasDescendant(inner, 'pointer_declarator');
      for (const name of inner ? declaredNames(inner) : []) {
        this.declare(name, name, initialised || !(scalar || pointer));
      }
    }
  }

  private declare(name: string, expr: string, assigned: boolean): void {
    const scope = this.scopes[this.scopes.length - 1];
    if (!scope) return;
    scope.vars.set(name, { name, expr, assigned });
    // Declaring a name is not mentioning it: a shadowing `int i;` must not count as given a value.
    scope.assigned.delete(name);
  }

  /** The variables in scope and holding values here, innermost function only, in declaration order. */
  private visible(): Var[] {
    const found = new Map<string, Var>();
    let start = this.scopes.length - 1;
    while (start > 0 && !this.scopes[start]!.fn) start--;
    for (let i = start; i < this.scopes.length; i++) {
      for (const v of this.scopes[i]!.vars.values()) {
        // An inner declaration hides an outer one of the same name, whether or not it has a value.
        found.delete(v.name);
        let assigned = v.assigned;
        for (let j = i; j < this.scopes.length && !assigned; j++) assigned = this.scopes[j]!.assigned.has(v.name);
        if (assigned) found.set(v.name, v);
      }
    }
    return [...found.values()];
  }

  /** `__l`: a step before the statement on this line; `__x`: returning with no value. */
  private step(s: Node | number, call: '__l' | '__x' = '__l'): string {
    const vars = this.visible();
    const names = vars.map((v) => v.name).join(',');
    return `__mc::${call}(${typeof s === 'number' ? s : row(s)}, "${names}"${vars.map((v) => `, ${v.expr}`).join('')}); `;
  }

  // ── Classes ────────────────────────────────────────────────────────────────

  /** A class or struct: `__mc_fields` listing its fields, then its member functions. */
  private classDef(node: Node): void {
    const body = node.childForFieldName('body');
    if (!body) return;
    const nameNode = node.childForFieldName('name');
    const cls = nameNode ? baseName(nameNode.text) : null;
    if (node.type !== 'union_specifier' && this.wantsFields(node)) {
      const parts: string[] = [];
      const bases = node.namedChildren.find((c) => c?.type === 'base_class_clause');
      for (const b of bases?.namedChildren ?? []) {
        if (!b || b.type === 'access_specifier') continue;
        if (this.userClasses.has(baseName(b.text.split('::').pop() ?? ''))) parts.push(`${b.text}::__mc_fields(__o);`);
      }
      for (const m of body.namedChildren) {
        if (m?.type !== 'field_declaration' || isStatic(m)) continue;
        if (m.namedChildren.some((c) => c?.type === 'bitfield_clause')) continue;
        for (const d of m.childrenForFieldName('declarator')) {
          if (!d || hasFunctionDeclarator(d)) continue;
          for (const f of declaredNames(d)) parts.push(`__o.__f("${f}", ${f});`);
        }
      }
      this.insert(body.endIndex - 1, ` public: void __mc_fields(__mc::__O& __o) const { ${parts.join(' ')} } `);
    }
    for (const m of body.namedChildren) {
      if (!m) continue;
      if (m.type === 'function_definition') this.fn(m, { name: cls, isStatic: isStatic(m) });
      else if (m.type === 'template_declaration') {
        for (const c of m.namedChildren) {
          if (c?.type === 'function_definition') this.fn(c, { name: cls, isStatic: isStatic(c) });
          else if (c) this.visit(c);
        }
      } else if (m.type === 'friend_declaration') {
        for (const c of m.namedChildren) if (c) this.visit(c);
      } else this.expression(m);
    }
  }

  /** Not an anonymous struct member (`struct { int a; };` inside another), which cannot have one. */
  private wantsFields(node: Node): boolean {
    if (node.childForFieldName('name')) return true;
    const parent = node.parent;
    if (!parent) return false;
    if (parent.type === 'type_definition') return true;
    return parent.childrenForFieldName('declarator').some((d) => !!d);
  }
}

function row(n: Node): number {
  return n.startPosition.row + 1;
}

/** A class name without its template arguments: `Stack<T>` → `Stack`. */
function baseName(text: string): string {
  return text.replace(/<[\s\S]*$/, '').trim();
}

function isStatic(node: Node): boolean {
  return node.namedChildren.some((c) => c?.type === 'storage_class_specifier' && c.text === 'static');
}

function isConstexpr(node: Node): boolean {
  return node.children.some((c) => !!c && /^(constexpr|consteval)$/.test(c.text));
}

function isFriend(node: Node): boolean {
  return node.parent?.type === 'friend_declaration';
}

/** The function_declarator inside a definition's declarator (`Node* find(int)` nests it). */
function functionDeclarator(d: Node | null): Node | null {
  while (d) {
    if (d.type === 'function_declarator') return d;
    d = d.childForFieldName('declarator') ?? (d.type === 'reference_declarator' ? d.namedChildren[0] ?? null : null);
  }
  return null;
}

function hasFunctionDeclarator(d: Node): boolean {
  return d.type === 'function_declarator' || hasDescendant(d, 'function_declarator');
}

function hasDescendant(node: Node, type: string): boolean {
  return node.descendantsOfType(type).length > 0;
}

/** The names a declarator declares: `*p`, `&r`, `a[3]`, `[k, v]`. */
function declaredNames(d: Node): string[] {
  switch (d.type) {
    case 'identifier':
    case 'field_identifier':
      return [d.text];
    case 'structured_binding_declarator':
      return d.namedChildren.filter((c): c is Node => c?.type === 'identifier').map((c) => c.text);
    case 'pointer_declarator':
    case 'reference_declarator':
    case 'array_declarator':
    case 'parenthesized_declarator':
    case 'attributed_declarator':
    case 'init_declarator': {
      const inner = d.childForFieldName('declarator') ?? d.namedChildren.find((c) => c && c.type !== 'type_qualifier' && c.type !== 'ms_pointer_modifier') ?? null;
      return inner ? declaredNames(inner) : [];
    }
    default:
      // function declarators (prototypes, function pointers), parameter packs, operator names.
      return [];
  }
}

// ── Types ─────────────────────────────────────────────────────────────────────

/** How many template arguments a type keeps when shown (the rest are defaults nobody wrote). */
const KEEP_ARGS: Record<string, number> = {
  basic_string: 1,
  basic_string_view: 1,
  vector: 1,
  deque: 1,
  list: 1,
  forward_list: 1,
  set: 1,
  multiset: 1,
  unordered_set: 1,
  unordered_multiset: 1,
  map: 2,
  multimap: 2,
  unordered_map: 2,
  unordered_multimap: 2,
  stack: 1,
  queue: 1,
  priority_queue: 1,
  unique_ptr: 1,
};

const cleaned = new Map<string, string>();

/** A type as Clang spells it (`std::__2::vector<int, std::__2::allocator<int> >`), as written (`vector<int>`). */
export function cleanCppType(raw: string): string {
  let shown = cleaned.get(raw);
  if (shown === undefined) {
    const anonymous = /\(anonymous (struct|class|union) at /.exec(raw);
    if (/\(lambda at /.test(raw)) shown = 'lambda';
    else if (anonymous) shown = anonymous[1]!;
    else {
      shown = simplify(raw.replace(/std::__2::/g, '').replace(/\bstd::/g, ''))
        .replace(/\bbasic_string<char>/g, 'string')
        .replace(/\bbasic_string_view<char>/g, 'string_view')
        .replace(/\s+([*&[(])/g, '$1')
        .replace(/\s*>/g, '>');
    }
    if (cleaned.size < 2000) cleaned.set(raw, shown);
  }
  return shown;
}

function simplify(s: string): string {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) return out + s.slice(i);
    const args: string[] = [];
    let depth = 0;
    let start = lt + 1;
    let j = lt;
    for (; j < s.length; j++) {
      const c = s[j];
      if (c === '<') depth++;
      else if (c === '>' && --depth === 0) break;
      else if (c === ',' && depth === 1) {
        args.push(s.slice(start, j));
        start = j + 1;
      }
    }
    if (j >= s.length) return out + s.slice(i);
    args.push(s.slice(start, j));
    const head = s.slice(i, lt);
    const name = /(\w+)\s*$/.exec(head)?.[1] ?? '';
    let kept = args.map((a) => simplify(a.trim()));
    const keep = KEEP_ARGS[name];
    if (keep !== undefined) kept = kept.slice(0, keep);
    out += `${head}<${kept.join(', ')}>`;
    i = j + 1;
  }
  return out;
}

// ── The stream ────────────────────────────────────────────────────────────────

const COMMAND = '\x02T';

/**
 * Takes the recorder's steps out of the program's stderr. `write` gets stderr as it arrives and
 * returns what the program itself wrote; each complete step goes to `onStep` (the JSON) and the
 * step limit to `onLimit`.
 */
export class TraceStream {
  private pending = '';

  constructor(
    private readonly onStep: (json: string) => void,
    private readonly onLimit: () => void,
  ) {}

  write(text: string): string {
    let shown = '';
    let s = this.pending + text;
    this.pending = '';
    for (;;) {
      const at = s.indexOf(COMMAND);
      if (at < 0) {
        // Keep a trailing \x02 back: the T may be in the next write.
        if (s.endsWith('\x02')) {
          this.pending = '\x02';
          s = s.slice(0, -1);
        }
        return shown + s;
      }
      shown += s.slice(0, at);
      const end = s.indexOf('\n', at);
      if (end < 0) {
        this.pending = s.slice(at);
        return shown;
      }
      const body = s.slice(at + COMMAND.length, end);
      if (body === '!') this.onLimit();
      else this.onStep(body);
      s = s.slice(end + 1);
    }
  }
}

/** Type names in a step as written, and `ret` (a returned object's type) as its note. */
export function tidyStep<S extends { frames: { vars: [string, Value][] }[]; heap: Record<string, { t: string }>; note?: string }>(
  step: S & { ret?: string },
): S {
  for (const f of step.frames) for (const [, v] of f.vars) tidyValue(v);
  for (const o of Object.values(step.heap)) {
    o.t = cleanCppType(o.t);
    const h = o as { items?: Value[]; entries?: [Value, Value][]; attrs?: [string, Value][] };
    for (const v of h.items ?? []) tidyValue(v);
    for (const [k, v] of h.entries ?? []) {
      tidyValue(k);
      tidyValue(v);
    }
    for (const [, v] of h.attrs ?? []) tidyValue(v);
  }
  if (step.ret !== undefined) {
    step.note = `returns ${cleanCppType(step.ret)}`;
    delete step.ret;
  }
  return step;
}

type Value = { k: 'p'; t: string; v: string } | { k: 'r'; id: number };

function tidyValue(v: Value): void {
  if (v.k !== 'p') return;
  const shownAsType = v.v === v.t;
  v.t = cleanCppType(v.t);
  if (shownAsType) v.v = v.t;
}

// ── The recorder ──────────────────────────────────────────────────────────────

/**
 * The recorder, put in front of the program. It includes only C headers and <type_traits> /
 * <utility>, so it brings no names a program's own `using namespace std;` could collide with.
 * Values are read through `if constexpr`: numbers, chars, bools, enums, strings and C strings are
 * shown as they are; arrays, the program's classes (`__mc_fields`), pairs, containers and
 * container adaptors go in the heap, keyed by address and type for the whole run; a pointer to one
 * of those is a reference to it when it points inside memory, otherwise its address.
 */
export function traceHeader(maxSteps: number, breakpoints: number[] = [], globals = false): string {
  const bps = breakpoints.filter((n) => Number.isInteger(n) && n > 0);
  return String.raw`#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <type_traits>
#include <utility>
namespace __mc {
enum { MAX = ${maxSteps}, ITEMS = 60, OBJECTS = 400, CHARS = 200, BPS = ${bps.length}, GLOBALS = ${globals ? 1 : 0} };
inline const int bpLines[] = { ${[...bps, 0].join(', ')} };
inline bool started = BPS == 0;
inline int skipped = 0;
inline void (*flushHook)() = nullptr;

struct W {
  char* p = nullptr;
  size_t n = 0, cap = 0;
  W() = default;
  W(const W&) = delete;
  W& operator=(const W&) = delete;
  ~W() { free(p); }
  bool room(size_t m) {
    if (n + m < cap) return true;
    size_t c = cap ? cap : 1024;
    while (c <= n + m) c *= 2;
    char* q = static_cast<char*>(realloc(p, c));
    if (!q) return false;
    p = q;
    cap = c;
    return true;
  }
  W& add(const char* t, size_t len) {
    if (len && room(len)) { memcpy(p + n, t, len); n += len; }
    return *this;
  }
  W& add(const char* t) { return add(t, strlen(t)); }
  W& add(const W& w) { return add(w.p, w.n); }
  W& ch(char c) { return add(&c, 1); }
  W& num(long long v) { char b[24]; return add(b, (size_t)snprintf(b, sizeof b, "%lld", v)); }
  W& json(const char* t, size_t len) {
    ch('"');
    for (size_t i = 0; i < len; i++) {
      unsigned char c = (unsigned char)t[i];
      if (c == '"' || c == '\\') { ch('\\'); ch((char)c); }
      else if (c < 32 || c == 127) { char b[8]; add(b, (size_t)snprintf(b, sizeof b, "\\u%04x", c)); }
      else ch((char)c);
    }
    return ch('"');
  }
  W& json(const char* t) { return json(t, strlen(t)); }
  W& json(const W& w) { return json(w.p ? w.p : "", w.n); }
};

inline void quote(W& t, const char* s, size_t len, char q) {
  t.ch(q);
  for (size_t i = 0; i < len && i < CHARS; i++) {
    char c = s[i];
    if (c == '\\') t.add("\\\\");
    else if (c == '\n') t.add("\\n");
    else if (c == '\t') t.add("\\t");
    else if (c == '\r') t.add("\\r");
    else if (c == 0) t.add("\\0");
    else if ((unsigned char)c < 32) { char b[8]; t.add(b, (size_t)snprintf(b, sizeof b, "\\x%02x", (unsigned char)c)); }
    else { if (c == q) t.ch('\\'); t.ch(c); }
  }
  if (len > CHARS) t.add("\xe2\x80\xa6");
  t.ch(q);
}

inline unsigned long long memEnd() { return (unsigned long long)__builtin_wasm_memory_size(0) * 65536u; }
inline bool ok(const void* p, size_t size) {
  unsigned long long a = (uintptr_t)p;
  return a >= 1024 && a + size <= memEnd();
}

template<class T> const char* tn() {
  static char name[512];
  if (!name[0]) {
    const char* f = __PRETTY_FUNCTION__;
    const char* a = strstr(f, "T = ");
    size_t len = 1;
    if (a) { a += 4; len = strlen(a); if (len && a[len - 1] == ']') len--; }
    else a = "?";
    if (len > sizeof name - 1) len = sizeof name - 1;
    memcpy(name, a, len);
    name[len] = 0;
  }
  return name;
}

typedef void (*Body)(W&, const void*);
template<class T> void val(W& w, const T& v);

struct __O {
  W* w;
  bool first;
  template<class T> void __f(const char* name, const T& v) {
    if (!first) w->ch(',');
    first = false;
    w->ch('[').json(name).ch(',');
    val(*w, v);
    w->ch(']');
  }
};

template<class...> using void_t = void;
template<class T, class = void> struct has_fields : std::false_type {};
template<class T> struct has_fields<T, void_t<decltype(std::declval<const T&>().__mc_fields(std::declval<__O&>()))>> : std::true_type {};
template<class T, class = void> struct is_str : std::false_type {};
template<class T> struct is_str<T, void_t<typename T::traits_type, decltype(std::declval<const T&>().data()), decltype(std::declval<const T&>().size())>>
  : std::is_same<std::remove_cv_t<std::remove_pointer_t<decltype(std::declval<const T&>().data())>>, char> {};
template<class T, class = void> struct is_pair : std::false_type {};
template<class T> struct is_pair<T, void_t<typename T::first_type, typename T::second_type, decltype(std::declval<const T&>().first), decltype(std::declval<const T&>().second)>> : std::true_type {};
template<class T, class = void> struct is_iter : std::false_type {};
template<class T> struct is_iter<T, void_t<decltype(std::declval<const T&>().begin() != std::declval<const T&>().end()), decltype(*std::declval<const T&>().begin())>> : std::true_type {};
template<class T, class = void> struct is_map : std::false_type {};
template<class T> struct is_map<T, void_t<typename T::key_type, typename T::mapped_type>> : std::true_type {};
template<class T, class = void> struct is_adaptor : std::false_type {};
template<class T> struct is_adaptor<T, void_t<typename T::container_type>> : std::true_type {};
template<class T, class = void> struct is_smart : std::false_type {};
template<class T> struct is_smart<T, void_t<typename T::element_type, decltype(std::declval<const T&>().get())>> : std::true_type {};
template<class T, class = void> struct has_size : std::false_type {};
template<class T> struct has_size<T, void_t<decltype(std::declval<const T&>().size())>> : std::true_type {};
template<class T, class = void> struct bool_items : std::false_type {};
template<class T> struct bool_items<T, void_t<typename T::value_type>> : std::is_same<typename T::value_type, bool> {};

template<class T> constexpr bool boxed() {
  if constexpr (std::is_array_v<T>) return std::extent_v<T> > 0 && !std::is_same_v<std::remove_cv_t<std::remove_extent_t<T>>, char>;
  else if constexpr (!std::is_class_v<T>) return false;
  else if constexpr (has_fields<T>::value) return true;
  else if constexpr (is_str<T>::value || is_smart<T>::value) return false;
  else return is_pair<T>::value || is_iter<T>::value || is_adaptor<T>::value;
}

// ── The heap: an id per (address, type), kept for the run; each step lists what it reaches ──
struct Id { const void* a; Body f; int id, stamp; };
inline Id* ids = nullptr;
inline unsigned idCap = 0, idCount = 0;
inline int nextId = 0, stamp = 0;
struct Q { const void* a; Body f; int id; };
inline Q queue[OBJECTS];
inline int queued = 0;

inline unsigned slot(const void* a, Body f) {
  return (unsigned)(((uintptr_t)a * 2654435761u) ^ ((uintptr_t)f * 40503u)) & (idCap - 1);
}
inline int enqueue(const void* a, Body f) {
  if ((idCount + 1) * 2 > idCap) {
    unsigned cap = idCap ? idCap * 2 : 1024;
    Id* grown = static_cast<Id*>(calloc(cap, sizeof(Id)));
    if (!grown) return 0;
    Id* old = ids;
    unsigned oldCap = idCap;
    ids = grown;
    idCap = cap;
    for (unsigned i = 0; i < oldCap; i++) {
      if (!old[i].f) continue;
      unsigned h = slot(old[i].a, old[i].f);
      while (ids[h].f) h = (h + 1) & (idCap - 1);
      ids[h] = old[i];
    }
    free(old);
  }
  unsigned h = slot(a, f);
  while (ids[h].f && (ids[h].a != a || ids[h].f != f)) h = (h + 1) & (idCap - 1);
  Id& e = ids[h];
  if (!e.f) { e.a = a; e.f = f; e.id = ++nextId; e.stamp = 0; idCount++; }
  if (e.stamp == stamp) return e.id;
  if (queued >= OBJECTS) return 0;
  e.stamp = stamp;
  queue[queued++] = Q{a, f, e.id};
  return e.id;
}

inline void prim(W& w, const char* t, const char* v, size_t n) {
  w.add("{\"k\":\"p\",\"t\":").json(t).add(",\"v\":").json(v, n).ch('}');
}
inline void prim(W& w, const char* t, const W& v) { prim(w, t, v.p ? v.p : "", v.n); }
inline void ref(W& w, const void* a, Body f, const char* t) {
  int id = enqueue(a, f);
  if (!id) { prim(w, t, t, strlen(t)); return; }
  w.add("{\"k\":\"r\",\"id\":").num(id).ch('}');
}

/** A NUL-terminated string, read no further than memory goes. */
inline void cstr(W& t, const char* s) {
  size_t n = 0;
  unsigned long long end = memEnd();
  while (n <= CHARS && (uintptr_t)(s + n) < end && s[n]) n++;
  quote(t, s, n, '"');
}

/** The text for a value shown as it is; false when it goes in the heap. */
template<class T> bool desc(W& t, const T& v) {
  using U = std::remove_cv_t<T>;
  if constexpr (std::is_function_v<U>) { t.add("function"); return true; }
  else if constexpr (std::is_same_v<U, bool>) { t.add(v ? "true" : "false"); return true; }
  else if constexpr (std::is_same_v<U, char>) { quote(t, &v, 1, '\''); return true; }
  else if constexpr (std::is_integral_v<U>) {
    char b[32];
    if constexpr (std::is_signed_v<U>) t.add(b, (size_t)snprintf(b, sizeof b, "%lld", (long long)v));
    else t.add(b, (size_t)snprintf(b, sizeof b, "%llu", (unsigned long long)v));
    return true;
  }
  else if constexpr (std::is_floating_point_v<U>) {
    char b[48];
    t.add(b, (size_t)snprintf(b, sizeof b, sizeof(U) == sizeof(float) ? "%.7g" : "%.15g", (double)v));
    return true;
  }
  else if constexpr (std::is_enum_v<U>) { t.num((long long)v); return true; }
  else if constexpr (std::is_null_pointer_v<U>) { t.add("nullptr"); return true; }
  else if constexpr (std::is_array_v<U>) {
    if constexpr (std::is_same_v<std::remove_cv_t<std::remove_extent_t<U>>, char> && (std::extent_v<U> > 0)) {
      size_t n = 0;
      while (n < std::extent_v<U> && v[n]) n++;
      quote(t, v, n, '"');
      return true;
    } else if constexpr (std::extent_v<U> == 0) {
      t.add(tn<U>());
      return true;
    } else return false;
  }
  else if constexpr (std::is_pointer_v<U>) {
    if (!v) { t.add("nullptr"); return true; }
    if constexpr (std::is_same_v<std::remove_cv_t<std::remove_pointer_t<U>>, char>) {
      if (ok(v, 1)) { cstr(t, v); return true; }
    }
    char b[24];
    t.add(b, (size_t)snprintf(b, sizeof b, "0x%lx", (unsigned long)(uintptr_t)v));
    return true;
  }
  else if constexpr (is_str<U>::value) { quote(t, v.data(), v.size(), '"'); return true; }
  else return false;
}

template<class T> void obj(W& w, const void* p);

template<class T> void val(W& w, const T& v) {
  using U = std::remove_cv_t<T>;
  if constexpr (std::is_pointer_v<U>) {
    using E = std::remove_cv_t<std::remove_pointer_t<U>>;
    if constexpr (boxed<E>()) {
      if (v && ok(v, sizeof(E))) { ref(w, v, &obj<E>, tn<E>()); return; }
    }
    W t;
    desc(t, v);
    prim(w, tn<U>(), t);
  }
  else if constexpr (is_smart<U>::value) val(w, v.get());
  else if constexpr (boxed<U>()) ref(w, __builtin_addressof(v), &obj<U>, tn<U>());
  else {
    W t;
    if (!desc(t, v)) t.add(tn<U>());
    prim(w, tn<U>(), t);
  }
}

template<class C> void seq(W& w, const C& c, bool entries) {
  w.add(entries ? ",\"entries\":[" : ",\"items\":[");
  int n = 0;
  auto it = c.begin();
  auto end = c.end();
  for (; it != end && n < ITEMS; ++it) {
    const auto& e = *it;
    if (!ok(__builtin_addressof(e), sizeof e)) break;
    if (n) w.ch(',');
    if constexpr (is_map<C>::value) {
      w.ch('[');
      val(w, e.first);
      w.ch(',');
      val(w, e.second);
      w.ch(']');
    } else if constexpr (bool_items<C>::value) val(w, (bool)e);
    else val(w, e);
    n++;
  }
  w.ch(']');
  long long more = 0;
  if (it != end) {
    if constexpr (has_size<C>::value) more = (long long)c.size() - n;
    else for (; it != end && more < 100000; ++it) more++;
  }
  if (more > 0) w.add(",\"more\":").num(more);
}

/** The container inside a stack, queue or priority_queue (a protected member). */
template<class S> struct Peek : S {
  static const typename S::container_type& get(const S& s) { return s.*(&Peek::c); }
};

template<class T> void obj(W& w, const void* p) {
  const T& v = *static_cast<const T*>(p);
  w.add("{\"t\":").json(tn<T>());
  if constexpr (std::is_array_v<T>) {
    w.add(",\"items\":[");
    size_t n = std::extent_v<T>;
    for (size_t i = 0; i < n && i < ITEMS; i++) {
      if (i) w.ch(',');
      val(w, v[i]);
    }
    w.ch(']');
    if (n > ITEMS) w.add(",\"more\":").num((long long)(n - ITEMS));
  }
  else if constexpr (has_fields<T>::value) {
    w.add(",\"attrs\":[");
    __O o{&w, true};
    v.__mc_fields(o);
    w.ch(']');
  }
  else if constexpr (is_pair<T>::value) {
    w.add(",\"attrs\":[[\"first\",");
    val(w, v.first);
    w.add("],[\"second\",");
    val(w, v.second);
    w.add("]]");
  }
  else if constexpr (is_iter<T>::value) seq(w, v, is_map<T>::value);
  else if constexpr (is_adaptor<T>::value) seq(w, Peek<T>::get(v), false);
  w.ch('}');
}

// ── Frames and steps ──
struct Slot { const void* a; Body f; };
struct Frame { const char* name; const char* names; int start, n; };
inline Frame* frames = nullptr;
inline int depth = 0, frameCap = 0;
inline Slot* slots = nullptr;
inline int slotCap = 0;
inline int steps = 0;
inline bool busy = false;

inline void push(const char* name) {
  if (depth >= frameCap) {
    int cap = frameCap ? frameCap * 2 : 64;
    void* f = realloc(frames, (size_t)cap * sizeof(Frame));
    if (f) { frames = static_cast<Frame*>(f); frameCap = cap; }
  }
  if (depth < frameCap) {
    int start = depth ? frames[depth - 1].start + frames[depth - 1].n : 0;
    frames[depth] = Frame{name, "", start, 0};
  }
  depth++;
}

struct __F {
  explicit __F(const char* name) { push(name); }
  ~__F() { if (depth > 0) depth--; }
  __F(const __F&) = delete;
  __F& operator=(const __F&) = delete;
};

inline void flushOut() {
  fflush(stdout);
  if (flushHook) flushHook();
  fflush(stdout);
}

inline void send(const char* t, size_t n) {
  flushOut();
  fwrite("\002T", 1, 2, stderr);
  if (n) fwrite(t, 1, n, stderr);
  fputc('\n', stderr);
  fflush(stderr);
}

// ── Globals: registered once, after their initializers ──
inline const char* gNames = "";
inline Slot* gSlots = nullptr;
inline int gCount = 0;
template<class T> void at(W& w, const void* p);
template<class... T> int __globals(const char* names, const T&... v) {
  const Slot s[] = { Slot{__builtin_addressof(v), &at<T>}..., Slot{nullptr, nullptr} };
  int n = (int)sizeof...(T);
  gSlots = static_cast<Slot*>(malloc((size_t)(n + 1) * sizeof(Slot)));
  if (!gSlots) return 0;
  for (int i = 0; i < n; i++) gSlots[i] = s[i];
  gNames = names;
  gCount = n;
  return n;
}

inline void frameVars(W& w, const char* name, const Slot* sl, int n) {
  for (int k = 0; k < n; k++) {
    const char* comma = strchr(name, ',');
    size_t len = comma ? (size_t)(comma - name) : strlen(name);
    if (k) w.ch(',');
    w.ch('[').json(name, len).ch(',');
    sl[k].f(w, sl[k].a);
    w.ch(']');
    name += comma ? len + 1 : len;
  }
}

inline void record(int line, const char* event, const W* note, const char* ret) {
  if (!started) {
    bool hit = false;
    for (int i = 0; i < BPS; i++) if (bpLines[i] == line) hit = true;
    if (!hit) { skipped++; return; }
    started = true;
    W s;
    s.ch('s').num(skipped);
    send(s.p, s.n);
  }
  if (steps >= MAX) {
    send("!", 1);
    _Exit(0);
  }
  steps++;
  busy = true;
  stamp++;
  queued = 0;
  W w;
  w.add("{\"line\":").num(line).add(",\"event\":\"").add(event).add("\",\"frames\":[");
  if (GLOBALS) {
    w.add("{\"func\":\"Globals\",\"vars\":[");
    frameVars(w, gNames, gSlots, gCount);
    w.add("]}");
  }
  int live = depth < frameCap ? depth : frameCap;
  for (int i = 0; i < live; i++) {
    const Frame& f = frames[i];
    if (i || GLOBALS) w.ch(',');
    w.add("{\"func\":").json(f.name).add(",\"vars\":[");
    frameVars(w, f.names, slots + f.start, f.n);
    w.add("]}");
  }
  w.add("],\"heap\":{");
  for (int i = 0; i < queued; i++) {
    if (i) w.ch(',');
    w.ch('"').num(queue[i].id).add("\":");
    queue[i].f(w, queue[i].a);
  }
  w.ch('}');
  if (note) w.add(",\"note\":").json(*note);
  if (ret) w.add(",\"ret\":").json(ret);
  w.ch('}');
  busy = false;
  send(w.p, w.n);
}

template<class T> void at(W& w, const void* p) { val(w, *static_cast<const T*>(p)); }

template<class... T> void frameStep(int line, const char* event, const char* names, const T&... v) {
  if (busy || depth == 0 || depth > frameCap) return;
  Frame& f = frames[depth - 1];
  const Slot s[] = { Slot{__builtin_addressof(v), &at<T>}..., Slot{nullptr, nullptr} };
  int n = (int)sizeof...(T);
  if (f.start + n > slotCap) {
    int cap = slotCap ? slotCap : 256;
    while (cap < f.start + n) cap *= 2;
    void* grown = realloc(slots, (size_t)cap * sizeof(Slot));
    if (grown) { slots = static_cast<Slot*>(grown); slotCap = cap; }
  }
  if (f.start + n <= slotCap) {
    for (int i = 0; i < n; i++) slots[f.start + i] = s[i];
    f.n = n;
    f.names = names;
  } else f.n = 0;
  record(line, event, nullptr, nullptr);
}
template<class... T> void __l(int line, const char* names, const T&... v) { frameStep(line, "line", names, v...); }
template<class... T> void __x(int line, const char* names, const T&... v) { frameStep(line, "return", names, v...); }

template<class T> void retnote(int line, const T& v) {
  if (busy || depth == 0) return;
  using U = std::remove_cv_t<T>;
  W t;
  bool shown;
  if constexpr (std::is_pointer_v<U>) {
    if constexpr (boxed<std::remove_cv_t<std::remove_pointer_t<U>>>()) shown = v == nullptr && desc(t, v);
    else shown = desc(t, v);
  } else if constexpr (is_smart<U>::value) shown = false;
  else shown = !boxed<U>() && desc(t, v);
  if (shown) {
    W note;
    note.add("returns ").add(t);
    record(line, "return", &note, nullptr);
  } else record(line, "return", nullptr, tn<U>());
}
template<class T> T&& __r(int line, T&& v) { retnote(line, v); return static_cast<T&&>(v); }
template<class T> void __rv(int line, const T& v) { retnote(line, v); }
}`;
}

/** After the program: flush `cout` at each step even when it is not synced with stdio. */
const TRACE_FOOTER = `#ifdef _LIBCPP_IOSTREAM
namespace __mc { inline void __flushCout() { std::cout.flush(); } struct __CoutHook { __CoutHook() { flushHook = &__flushCout; } }; static __CoutHook __coutHook; }
#endif
`;
