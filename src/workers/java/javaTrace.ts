/**
 * Trace for Java: the student's source is parsed with tree-sitter and calls into an injected
 * recorder (`__McTrace`, TRACE_SOURCE below) are spliced into the text, every one on the line it
 * belongs to, so javac's line numbers (and the trace's) stay the student's own.
 *
 * - before each statement: `__McTrace.l(LINE, new String[]{"x:int", "s"}, new Object[]{x, s});`
 *   with the function's own parameters and locals that are surely assigned there (a declaration
 *   with a value, a parameter or loop variable, or a plain `x = …;` earlier in a block that encloses
 *   this one), plus `this` in an instance method. Only the function's own: a lambda may read a
 *   captured local only if it is effectively final, which a parse cannot tell;
 * - each method, constructor and block lambda: `__McTrace.e("name"); try { … } finally {
 *   __McTrace.x(); }`, after `super(…)` / `this(…)` in a constructor;
 * - each `return e;` in a method: `return __McTrace.r(LINE, e);`, through a cast to the method's
 *   type when that is primitive, so the overload for it is chosen;
 * - a function with no value to return gets a return step, `__McTrace.v(…)` with the same
 *   variables as `l`, before each `return;` and at the end of its body (on the closing brace's
 *   line), so the last line's output and changes are seen. At the end only where
 *   `completesNormally` is sure the end is reachable: javac refuses an unreachable statement;
 * - each class and record: `implements __McFields` and two methods listing its fields, so the
 *   recorder can show an object without reflection (TeaVM has little);
 * - each class and record with static fields (not inside a method): a `static { __McTrace.s(…) }`
 *   block last in its body, registering a supplier of those fields when the class is initialised,
 *   so every step shows a "Statics" frame with them (as `Class.field`) once the class exists;
 * - a single statement where a block could be (`if (a) b;`) gets braces, so it can be preceded.
 *
 * Anything this gets wrong shows up as a compile error in the traced source, and the worker then
 * runs the program untraced with a note (see java.worker.ts). The recorder reports each step over
 * the stderr command channel (`COMMAND_CHAR` + `T` + JSON + newline, see javaPipeline.ts).
 */
import type { Node, Tree } from 'web-tree-sitter';
import { COMMAND_CHAR } from './javaFileSystem';

export const TRACE_SOURCE_PATH = '__McTrace.java';
/** The recorder's own exception, thrown at the step limit; an Error so `catch (Exception e)` misses it. */
export const TRACE_LIMIT_CLASS = '__McTraceLimit';

export interface JavaTraceParser {
  parse(text: string): Tree | null;
}

interface Var {
  name: string;
  /** The declared type when it is primitive, so the value is shown as that type. */
  prim: string | null;
  assigned: boolean;
}

interface Scope {
  vars: Map<string, Var>;
  /** Names assigned by a plain `x = …;` statement earlier in this block. */
  assigned: Set<string>;
  /** A function's outermost scope: nothing outside it is visible. */
  fn: boolean;
}

interface Insert {
  at: number;
  text: string;
  seq: number;
}

const PRIMITIVES = new Set(['int', 'long', 'short', 'byte', 'char', 'float', 'double', 'boolean']);

/** Statements that get a step before them. */
const TRACED = new Set([
  'local_variable_declaration',
  'expression_statement',
  'if_statement',
  'while_statement',
  'for_statement',
  'enhanced_for_statement',
  'do_statement',
  'return_statement',
  'break_statement',
  'continue_statement',
  'throw_statement',
  'try_statement',
  'try_with_resources_statement',
  'switch_expression',
  'yield_statement',
  'synchronized_statement',
  'assert_statement',
  'labeled_statement',
]);

/** Statements that may stand where a block could, and are given braces. */
const EMBEDDED_FIELDS: Record<string, string[]> = {
  if_statement: ['consequence', 'alternative'],
  while_statement: ['body'],
  for_statement: ['body'],
  enhanced_for_statement: ['body'],
  do_statement: ['body'],
};

const CLASS_LIKE = new Set(['class_declaration', 'record_declaration']);
const DECLARATIONS = new Set([...CLASS_LIKE, 'interface_declaration', 'enum_declaration']);

/**
 * The traced source, or a reason it cannot be traced. The result has the same number of lines as
 * the input, each holding the same code.
 */
export function instrumentJava(code: string, parser: JavaTraceParser): { code: string; statics: boolean } | { reason: string } {
  const tree = parser.parse(code);
  if (!tree) return { reason: 'the program could not be read' };
  try {
    const root = tree.rootNode;
    if (root.hasError) return { reason: 'the program has a syntax error' };
    if (root.namedChildren.some((n) => n?.type === 'package_declaration')) {
      return { reason: 'Trace does not follow a program with a package declaration' };
    }
    const inst = new JavaInstrumenter(code, root);
    return { code: inst.run(), statics: inst.statics };
  } finally {
    tree.delete();
  }
}

class JavaInstrumenter {
  private readonly inserts: Insert[] = [];
  private seq = 0;
  private readonly scopes: Scope[] = [];
  /** Every class and record the file declares: those get `__mcFields()`. */
  private readonly userClasses = new Set<string>();
  /** Some class registers static fields: every step then carries a Statics frame. */
  statics = false;

  constructor(
    private readonly code: string,
    private readonly root: Node,
  ) {}

  run(): string {
    for (const n of this.root.descendantsOfType([...CLASS_LIKE])) {
      const name = n?.childForFieldName('name')?.text;
      if (name) this.userClasses.add(name);
    }
    this.visitChildren(this.root, null);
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

  /** Anything that is not itself a statement list: look for classes, methods and lambdas inside. */
  private visitChildren(node: Node, fn: FnContext | null): void {
    for (const child of node.namedChildren) if (child) this.visit(child, fn);
  }

  private visit(node: Node, fn: FnContext | null): void {
    switch (node.type) {
      case 'class_declaration':
      case 'record_declaration':
        this.classFields(node);
        this.visitChildren(node, null);
        return;
      case 'method_declaration':
      case 'constructor_declaration':
        this.method(node);
        return;
      case 'lambda_expression':
        this.lambda(node);
        return;
      // Initializers run with no frame of their own; their lambdas and classes are still visited.
      case 'static_initializer':
      case 'compact_constructor_declaration':
        this.visitChildren(node, null);
        return;
      case 'class_body':
        for (const child of node.namedChildren) {
          // An instance initializer block.
          if (child?.type === 'block') this.visitChildren(child, null);
          else if (child) this.visit(child, null);
        }
        return;
      default:
        this.visitChildren(node, fn);
    }
  }

  private method(node: Node): void {
    const body = node.childForFieldName('body');
    if (!body) {
      this.visitChildren(node, null);
      return;
    }
    const isCtor = node.type === 'constructor_declaration';
    const name = node.childForFieldName('name')?.text ?? 'method';
    const typeNode = isCtor ? null : node.childForFieldName('type');
    const returnType = typeNode && typeNode.type !== 'void_type' ? typeNode.text : null;
    const isStatic = hasModifier(node, 'static');
    const fn: FnContext = { returnType, lambda: false };

    this.scopes.push({ vars: new Map(), assigned: new Set(), fn: true });
    if (!isStatic) this.declare('this', null, true);
    // main's String[] args: there are never any here, and an empty array in the heap is noise.
    if (!(isStatic && name === 'main')) this.parameters(node.childForFieldName('parameters'));

    let statements = body.namedChildren.filter((c): c is Node => !!c);
    let open = body.startIndex + 1;
    // super(…) / this(…) must come first in a constructor, so the frame starts after it.
    const first = statements[0];
    if (isCtor && first?.type === 'explicit_constructor_invocation') {
      this.visitChildren(first, null);
      open = first.endIndex;
      statements = statements.slice(1);
    }
    this.insert(open, ` __McTrace.e(${JSON.stringify(name)}); try {`);
    this.statements(statements, fn, false);
    if (!returnType) this.endStep(body, statements);
    this.insert(body.endIndex - 1, ` } finally { __McTrace.x(); } `);
    this.scopes.pop();
  }

  /**
   * A step as a function with no value to return falls off its end, so the last line's effects
   * (its output, a variable it changed) are seen. Only where the end is surely reachable: javac
   * refuses an unreachable statement, which would cost the whole trace.
   */
  private endStep(body: Node, statements: Node[]): void {
    const last = statements.filter((s) => s.type !== 'line_comment' && s.type !== 'block_comment').pop();
    if (last && !completesNormally(last)) return;
    this.insert(body.endIndex - 1, this.step(body.endPosition.row + 1, 'v'));
  }

  private lambda(node: Node): void {
    const body = node.childForFieldName('body');
    if (!body || body.type !== 'block') {
      this.visitChildren(node, null);
      return;
    }
    this.scopes.push({ vars: new Map(), assigned: new Set(), fn: true });
    const params = node.childForFieldName('parameters');
    if (params?.type === 'identifier') this.declare(params.text, null, true);
    else if (params?.type === 'inferred_parameters') {
      for (const p of params.namedChildren) if (p?.type === 'identifier') this.declare(p.text, null, true);
    } else this.parameters(params);
    this.insert(body.startIndex + 1, ` __McTrace.e("lambda"); try {`);
    const statements = body.namedChildren.filter((c): c is Node => !!c);
    this.statements(statements, { returnType: null, lambda: true }, false);
    // A lambda returning a value cannot complete normally, so this adds nothing there.
    this.endStep(body, statements);
    this.insert(body.endIndex - 1, ` } finally { __McTrace.x(); } `);
    this.scopes.pop();
  }

  private parameters(params: Node | null): void {
    if (!params) return;
    for (const p of params.namedChildren) {
      if (p?.type === 'formal_parameter') {
        const name = p.childForFieldName('name');
        if (name) this.declare(name.text, primitive(p.childForFieldName('type'), p.childForFieldName('dimensions')), true);
      } else if (p?.type === 'spread_parameter') {
        const decl = p.namedChildren.find((c) => c?.type === 'variable_declarator');
        const name = decl?.childForFieldName('name');
        if (name) this.declare(name.text, null, true);
      }
    }
  }

  /**
   * A list of statements in its own scope (a block, a switch group). `scoped` false means the
   * caller already pushed the scope (a function's parameters live in it).
   */
  private statements(list: Node[], fn: FnContext, scoped = true): void {
    if (scoped) this.scopes.push({ vars: new Map(), assigned: new Set(), fn: false });
    for (const s of list) {
      if (TRACED.has(s.type)) this.insert(s.startIndex, this.step(s));
      this.statement(s, fn);
      this.afterStatement(s);
    }
    if (scoped) this.scopes.pop();
  }

  /** One statement: its nested blocks, functions and classes. */
  private statement(s: Node, fn: FnContext): void {
    switch (s.type) {
      case 'block':
        this.statements(s.namedChildren.filter((c): c is Node => !!c), fn);
        return;
      case 'return_statement': {
        const value = s.namedChildren.find((c) => c && c.type !== 'comment');
        if (value) {
          this.expression(value, fn);
          if (!fn.lambda && fn.returnType && value.type !== 'lambda_expression' && value.type !== 'method_reference') {
            const cast = PRIMITIVES.has(fn.returnType) ? `(${fn.returnType})(` : '(';
            this.insert(value.startIndex, `__McTrace.r(${row(s)}, ${cast}`);
            this.insert(value.endIndex, '))');
          }
        } else {
          // `return;` from a void method: a return step, as one that falls off its end gets.
          this.insert(s.startIndex, this.step(row(s), 'v'));
        }
        return;
      }
      case 'labeled_statement': {
        // The label names the loop inside, so that loop keeps its place: no braces around it.
        const inner = s.namedChildren.filter((c): c is Node => !!c && c.type !== 'identifier');
        for (const i of inner) this.statement(i, fn);
        return;
      }
      case 'for_statement': {
        this.scopes.push({ vars: new Map(), assigned: new Set(), fn: false });
        for (const init of s.childrenForFieldName('init')) {
          if (!init) continue;
          this.expression(init, fn);
          if (init.type === 'local_variable_declaration') this.declareLocals(init);
        }
        for (const f of ['condition', 'update']) for (const c of s.childrenForFieldName(f)) if (c) this.expression(c, fn);
        this.embedded(s.childForFieldName('body'), fn);
        this.scopes.pop();
        return;
      }
      case 'enhanced_for_statement': {
        const value = s.childForFieldName('value');
        if (value) this.expression(value, fn);
        this.scopes.push({ vars: new Map(), assigned: new Set(), fn: false });
        const name = s.childForFieldName('name');
        if (name) this.declare(name.text, primitive(s.childForFieldName('type'), s.childForFieldName('dimensions')), true);
        this.embedded(s.childForFieldName('body'), fn);
        this.scopes.pop();
        return;
      }
      case 'try_with_resources_statement': {
        this.scopes.push({ vars: new Map(), assigned: new Set(), fn: false });
        const resources = s.childForFieldName('resources');
        for (const r of resources?.namedChildren ?? []) {
          if (!r) continue;
          this.expression(r, fn);
          const name = r.childForFieldName('name');
          if (name) this.declare(name.text, primitive(r.childForFieldName('type'), r.childForFieldName('dimensions')), true);
        }
        const body = s.childForFieldName('body');
        if (body) this.statement(body, fn);
        this.scopes.pop();
        for (const c of s.namedChildren) if (c && c !== body && c !== resources) this.statement(c, fn);
        return;
      }
      case 'catch_clause': {
        this.scopes.push({ vars: new Map(), assigned: new Set(), fn: false });
        const param = s.namedChildren.find((c) => c?.type === 'catch_formal_parameter');
        const name = param?.childForFieldName('name');
        if (name) this.declare(name.text, null, true);
        const body = s.childForFieldName('body');
        if (body) this.statement(body, fn);
        this.scopes.pop();
        return;
      }
      case 'try_statement':
      case 'finally_clause':
      case 'synchronized_statement':
        for (const c of s.namedChildren) if (c) this.statement(c, fn);
        return;
      case 'switch_expression':
        this.switchBlock(s, fn);
        return;
      default: {
        const fields = EMBEDDED_FIELDS[s.type];
        if (fields) {
          const bodies = fields.flatMap((f) => s.childrenForFieldName(f)).filter((c): c is Node => !!c);
          for (const c of s.namedChildren) if (c && !bodies.some((b) => b.id === c.id)) this.expression(c, fn);
          for (const b of bodies) this.embedded(b, fn);
          return;
        }
        // An expression (or a local class): look inside it for lambdas, classes and switches.
        this.expression(s, fn);
      }
    }
  }

  /** Expressions can hold switch expressions with blocks of statements, lambdas and classes. */
  private expression(node: Node, fn: FnContext): void {
    if (node.type === 'switch_expression') {
      this.switchBlock(node, fn);
      return;
    }
    if (node.type === 'lambda_expression' || node.type === 'class_body' || DECLARATIONS.has(node.type)) {
      this.visit(node, fn);
      return;
    }
    for (const c of node.namedChildren) if (c) this.expression(c, fn);
  }

  private switchBlock(s: Node, fn: FnContext): void {
    const condition = s.childForFieldName('condition');
    if (condition) this.expression(condition, fn);
    const body = s.childForFieldName('body');
    for (const group of body?.namedChildren ?? []) {
      if (!group) continue;
      if (group.type === 'switch_block_statement_group') {
        this.statements(group.namedChildren.filter((c): c is Node => !!c && c.type !== 'switch_label'), fn);
      } else if (group.type === 'switch_rule') {
        // `case 1 -> { … }` gets steps; `case 1 -> expr;` may be the switch's value, so stays as it is.
        for (const c of group.namedChildren) {
          if (!c || c.type === 'switch_label') continue;
          if (c.type === 'block') this.statement(c, fn);
          else this.expression(c, fn);
        }
      }
    }
  }

  /** The body of an if or a loop: a block as it is, a single statement given braces. */
  private embedded(body: Node | null, fn: FnContext): void {
    if (!body) return;
    if (body.type === 'block') {
      this.statement(body, fn);
      return;
    }
    if (!body.isNamed || !TRACED.has(body.type)) {
      // `;` or something unexpected: leave it.
      this.expression(body, fn);
      return;
    }
    this.insert(body.startIndex, `{ ${this.step(body)}`);
    this.scopes.push({ vars: new Map(), assigned: new Set(), fn: false });
    this.statement(body, fn);
    this.scopes.pop();
    this.insert(body.endIndex, ' }');
  }

  /** What a statement adds to the names visible after it. */
  private afterStatement(s: Node): void {
    if (s.type === 'local_variable_declaration') {
      this.declareLocals(s);
      return;
    }
    if (s.type === 'expression_statement') {
      const e = s.namedChildren[0];
      if (e?.type === 'assignment_expression' && e.childForFieldName('operator')?.text === '=') {
        const left = e.childForFieldName('left');
        if (left?.type === 'identifier') this.scopes[this.scopes.length - 1]?.assigned.add(left.text);
      }
    }
  }

  private declareLocals(decl: Node): void {
    const type = decl.childForFieldName('type');
    for (const d of decl.childrenForFieldName('declarator')) {
      const name = d?.childForFieldName('name');
      if (!d || !name) continue;
      this.declare(name.text, primitive(type, d.childForFieldName('dimensions')), d.childForFieldName('value') !== null);
    }
  }

  private declare(name: string, prim: string | null, assigned: boolean): void {
    this.scopes[this.scopes.length - 1]?.vars.set(name, { name, prim, assigned });
  }

  /** The variables surely assigned here, innermost function only, in declaration order. */
  private visible(): Var[] {
    // Java forbids a local from hiding another, so every name is declared once in these scopes.
    const found: Var[] = [];
    let start = this.scopes.length - 1;
    while (start > 0 && !this.scopes[start]!.fn) start--;
    for (let i = start; i < this.scopes.length; i++) {
      for (const v of this.scopes[i]!.vars.values()) {
        let assigned = v.assigned;
        for (let j = i; j < this.scopes.length && !assigned; j++) assigned = this.scopes[j]!.assigned.has(v.name);
        if (assigned) found.push(v);
      }
    }
    return found;
  }

  /** `l`: a step before the statement on this line; `v`: a function returning with no value. */
  private step(s: Node | number, call: 'l' | 'v' = 'l'): string {
    const vars = this.visible();
    const names = vars.map((v) => JSON.stringify(v.prim ? `${v.name}:${v.prim}` : v.name)).join(', ');
    const values = vars.map((v) => v.name).join(', ');
    return `__McTrace.${call}(${typeof s === 'number' ? s : row(s)}, new String[]{${names}}, new Object[]{${values}}); `;
  }

  // ── Classes ────────────────────────────────────────────────────────────────

  /** `implements __McFields` and the two methods that list a class's fields for the recorder. */
  private classFields(node: Node): void {
    const body = node.childForFieldName('body');
    const name = node.childForFieldName('name')?.text;
    if (!body || !name) return;
    const fields: string[] = [];
    if (node.type === 'record_declaration') {
      for (const p of node.childForFieldName('parameters')?.namedChildren ?? []) {
        const n = p?.childForFieldName('name');
        if (n) fields.push(n.text);
      }
    } else {
      for (const member of body.namedChildren) {
        if (member?.type !== 'field_declaration' || hasModifier(member, 'static')) continue;
        for (const d of member.childrenForFieldName('declarator')) {
          const n = d?.childForFieldName('name');
          if (n) fields.push(n.text);
        }
      }
    }
    const superclass = node.childForFieldName('superclass');
    const superName = superclass?.namedChildren[0]?.text.replace(/<[\s\S]*$/, '').split('.').pop()?.trim();
    const inherits = !!superName && this.userClasses.has(superName);

    const interfaces = node.childForFieldName('interfaces');
    if (interfaces) this.insert(interfaces.endIndex, ', __McFields');
    else {
      const permits = node.namedChildren.find((c) => c?.type === 'permits');
      this.insert(permits ? permits.startIndex : body.startIndex, ' implements __McFields ');
    }
    const own = `new Object[]{${fields.map((f) => `${JSON.stringify(f)}, ${f}`).join(', ')}}`;
    const list = inherits ? `__McTrace.cat(super.__mcFields(), ${own})` : own;
    this.insert(
      body.endIndex - 1,
      ` public Object[] __mcFields() { return ${list}; } public String __mcType() { return ${JSON.stringify(name)}; } ${this.staticsBlock(node, body, name)}`,
    );
  }

  /**
   * A static block, last in the class so it runs after every static field's initializer, handing
   * the recorder the class's static fields. Not for a class declared inside a method or lambda.
   */
  private staticsBlock(node: Node, body: Node, name: string): string {
    for (let p = node.parent; p; p = p.parent) {
      if (p.type === 'method_declaration' || p.type === 'constructor_declaration' || p.type === 'lambda_expression' || p.type === 'object_creation_expression') return '';
    }
    const names: string[] = [];
    const values: string[] = [];
    for (const member of body.namedChildren) {
      if (member?.type !== 'field_declaration' || !hasModifier(member, 'static')) continue;
      const type = member.childForFieldName('type');
      for (const d of member.childrenForFieldName('declarator')) {
        const n = d?.childForFieldName('name');
        if (!n || n.text.startsWith('__')) continue;
        const prim = primitive(type, d!.childForFieldName('dimensions'));
        names.push(JSON.stringify(`${name}.${n.text}${prim ? `:${prim}` : ''}`));
        values.push(`${name}.${n.text}`);
      }
    }
    if (!names.length) return '';
    this.statics = true;
    return `static { __McTrace.s(new String[]{${names.join(', ')}}, () -> new Object[]{${values.join(', ')}}); } `;
  }
}

interface FnContext {
  /** The declared return type, null for void, a constructor or a lambda. */
  returnType: string | null;
  lambda: boolean;
}

function row(n: Node): number {
  return n.startPosition.row + 1;
}

/**
 * Whether javac would say this statement can complete normally (JLS 14.22), answered `false`
 * whenever it is not sure: a step after a statement that cannot is a compile error.
 */
export function completesNormally(s: Node): boolean {
  const named = (n: Node | null) => n?.namedChildren.filter((c): c is Node => !!c && c.type !== 'line_comment' && c.type !== 'block_comment') ?? [];
  // A loop condition javac might take for a constant `true`: absent, or anything but a plain comparison or call.
  const endless = (cond: Node | null) => {
    if (!cond) return true;
    const text = cond.text.replace(/^\(|\)$/g, '').trim();
    return text === 'true' || /^[A-Z_][A-Z0-9_]*$/.test(text) || /^\(*\s*true\b/.test(text);
  };
  switch (s.type) {
    case 'expression_statement':
    case 'local_variable_declaration':
    case 'assert_statement':
    case 'enhanced_for_statement':
    case 'class_declaration':
    case 'record_declaration':
    case 'interface_declaration':
    case 'enum_declaration':
    case ';':
      return true;
    case 'block': {
      const last = named(s).pop();
      return !last || completesNormally(last);
    }
    case 'if_statement': {
      const alt = s.childForFieldName('alternative');
      if (!alt) return true;
      const then = s.childForFieldName('consequence');
      return (!!then && completesNormally(then)) || completesNormally(alt);
    }
    case 'while_statement':
      return !endless(s.childForFieldName('condition'));
    case 'for_statement':
      return !endless(s.childForFieldName('condition'));
    case 'do_statement': {
      const body = s.childForFieldName('body');
      return !endless(s.childForFieldName('condition')) && !!body && completesNormally(body) && !/\b(continue|break)\b/.test(body.text);
    }
    case 'synchronized_statement': {
      const body = s.childForFieldName('body');
      return !!body && completesNormally(body);
    }
    case 'try_statement':
    case 'try_with_resources_statement': {
      const fin = s.namedChildren.find((c) => c?.type === 'finally_clause');
      if (fin) {
        const block = fin.namedChildren.find((c) => c?.type === 'block');
        if (!block || !completesNormally(block)) return false;
      }
      const body = s.childForFieldName('body');
      if (body && completesNormally(body)) return true;
      return s.namedChildren.some((c) => {
        if (c?.type !== 'catch_clause') return false;
        const b = c.childForFieldName('body');
        return !!b && completesNormally(b);
      });
    }
    default:
      // return, throw, break, continue, yield, switch, labeled statements: not sure, or never.
      return false;
  }
}

function hasModifier(node: Node, word: string): boolean {
  const mods = node.namedChildren.find((c) => c?.type === 'modifiers');
  return !!mods && new RegExp(`\\b${word}\\b`).test(mods.text);
}

/** The type's name when it is a primitive (and no array dimensions follow the variable's name). */
function primitive(type: Node | null, dims: Node | null): string | null {
  if (!type || dims) return null;
  return PRIMITIVES.has(type.text) ? type.text : null;
}

/**
 * The recorder. Each step goes to the host as one line on stderr: COMMAND_CHAR, `T`, the step as
 * JSON (without `out`, which the host adds), a newline. Objects get the same id for the whole run,
 * so the same list is the same box at every step.
 */
export function traceSource(maxSteps: number, opts: { breakpoints?: number[]; statics?: boolean } = {}): string {
  const bps = (opts.breakpoints ?? []).filter((n) => Number.isInteger(n) && n > 0);
  return `
interface __McFields {
    Object[] __mcFields();
    String __mcType();
}

final class ${TRACE_LIMIT_CLASS} extends Error {
    ${TRACE_LIMIT_CLASS}() { super("Trace stopped the program"); }
}

final class __McTrace {
    private static final int MAX = ${maxSteps};
    private static final int[] BREAKPOINTS = {${bps.join(', ')}};
    private static final boolean STATICS = ${opts.statics ? 'true' : 'false'};
    private static boolean started = BREAKPOINTS.length == 0;
    private static int skipped;
    private static final java.util.ArrayList<String[]> staticNames = new java.util.ArrayList<>();
    private static final java.util.ArrayList<java.util.function.Supplier<Object[]>> staticValues = new java.util.ArrayList<>();
    private static final int ITEMS = 60;
    private static final int OBJECTS = 400;
    private static final int CHARS = 200;
    private static final char COMMAND = ${COMMAND_CHAR};

    private static final class Frame {
        final String func;
        String[] names;
        Object[] values;
        Frame(String func) { this.func = func; }
    }

    private static final java.util.ArrayList<Frame> stack = new java.util.ArrayList<>();
    private static final java.util.IdentityHashMap<Object, Integer> ids = new java.util.IdentityHashMap<>();
    private static int steps;
    private static boolean busy;

    private __McTrace() {}

    public static void e(String func) {
        if (!busy) stack.add(new Frame(func));
    }

    public static void x() {
        if (!busy && !stack.isEmpty()) stack.remove(stack.size() - 1);
    }

    /** A class's static fields, registered as it is initialised. */
    public static void s(String[] names, java.util.function.Supplier<Object[]> values) {
        staticNames.add(names);
        staticValues.add(values);
    }

    private static Frame statics() {
        Frame f = new Frame("Statics");
        java.util.ArrayList<String> names = new java.util.ArrayList<>();
        java.util.ArrayList<Object> values = new java.util.ArrayList<>();
        for (int c = 0; c < staticNames.size(); c++) {
            Object[] v;
            try {
                v = staticValues.get(c).get();
            } catch (Throwable t) {
                continue;
            }
            String[] n = staticNames.get(c);
            for (int i = 0; i < n.length && i < v.length; i++) {
                names.add(n[i]);
                values.add(v[i]);
            }
        }
        f.names = names.toArray(new String[0]);
        f.values = values.toArray();
        return f;
    }

    public static void l(int line, String[] names, Object[] values) {
        if (busy) return;
        if (stack.isEmpty()) stack.add(new Frame("main"));
        Frame top = stack.get(stack.size() - 1);
        top.names = names;
        top.values = values;
        record(line, "line", null);
    }

    /** A function with no value to return, returning: its variables as they are now. */
    public static void v(int line, String[] names, Object[] values) {
        if (busy) return;
        if (stack.isEmpty()) stack.add(new Frame("main"));
        Frame top = stack.get(stack.size() - 1);
        top.names = names;
        top.values = values;
        record(line, "return", null);
    }

    public static Object[] cat(Object[] a, Object[] b) {
        Object[] all = new Object[a.length + b.length];
        System.arraycopy(a, 0, all, 0, a.length);
        System.arraycopy(b, 0, all, a.length, b.length);
        return all;
    }

    public static <T> T r(int line, T v) { ret(line, v, null); return v; }
    public static int r(int line, int v) { ret(line, Integer.valueOf(v), "int"); return v; }
    public static long r(int line, long v) { ret(line, Long.valueOf(v), "long"); return v; }
    public static short r(int line, short v) { ret(line, Short.valueOf(v), "short"); return v; }
    public static byte r(int line, byte v) { ret(line, Byte.valueOf(v), "byte"); return v; }
    public static char r(int line, char v) { ret(line, Character.valueOf(v), "char"); return v; }
    public static float r(int line, float v) { ret(line, Float.valueOf(v), "float"); return v; }
    public static double r(int line, double v) { ret(line, Double.valueOf(v), "double"); return v; }
    public static boolean r(int line, boolean v) { ret(line, Boolean.valueOf(v), "boolean"); return v; }

    private static void ret(int line, Object v, String prim) {
        if (busy) return;
        busy = true;
        String shown;
        try {
            shown = describe(v, prim);
        } catch (Throwable t) {
            shown = "?";
        } finally {
            busy = false;
        }
        record(line, "return", "returns " + shown);
    }

    private static void record(int line, String event, String note) {
        if (!started) {
            boolean hit = false;
            for (int b : BREAKPOINTS) if (b == line) hit = true;
            if (!hit) {
                skipped++;
                return;
            }
            started = true;
            send("s" + skipped);
        }
        if (steps >= MAX) {
            send("!");
            throw new ${TRACE_LIMIT_CLASS}();
        }
        steps++;
        busy = true;
        String text = null;
        try {
            text = step(line, event, note);
        } catch (Throwable t) {
            // Nothing the recorder does may throw into the program; the step is simply not shown.
        } finally {
            busy = false;
        }
        if (text != null) send(text);
    }

    private static void send(String text) {
        System.out.flush();
        System.err.print(COMMAND);
        System.err.print('T');
        System.err.print(text);
        System.err.print('\\n');
        System.err.flush();
    }

    // ── One step ────────────────────────────────────────────────────────

    private static java.util.ArrayList<Object> queue;
    private static java.util.IdentityHashMap<Object, Boolean> queued;

    private static String step(int line, String event, String note) {
        queue = new java.util.ArrayList<>();
        queued = new java.util.IdentityHashMap<>();
        StringBuilder sb = new StringBuilder();
        sb.append("{\\"line\\":").append(line).append(",\\"event\\":\\"").append(event).append("\\",\\"frames\\":[");
        java.util.ArrayList<Frame> all = new java.util.ArrayList<>();
        if (STATICS) all.add(statics());
        all.addAll(stack);
        for (int f = 0; f < all.size(); f++) {
            Frame frame = all.get(f);
            if (f > 0) sb.append(',');
            sb.append("{\\"func\\":");
            str(sb, frame.func);
            sb.append(",\\"vars\\":[");
            if (frame.names != null && frame.values != null) {
                for (int i = 0; i < frame.names.length && i < frame.values.length; i++) {
                    if (i > 0) sb.append(',');
                    String name = frame.names[i];
                    String prim = null;
                    int colon = name.indexOf(':');
                    if (colon >= 0) {
                        prim = name.substring(colon + 1);
                        name = name.substring(0, colon);
                    }
                    sb.append('[');
                    str(sb, name);
                    sb.append(',');
                    safeValue(sb, frame.values[i], prim);
                    sb.append(']');
                }
            }
            sb.append("]}");
        }
        sb.append("],\\"heap\\":{");
        for (int i = 0; i < queue.size(); i++) {
            if (i > 0) sb.append(',');
            Object o = queue.get(i);
            sb.append('"').append(ids.get(o)).append("\\":");
            // An object that cannot be read (a library class TeaVM implements differently, say)
            // is shown as a box saying so, not as a step that never arrives.
            StringBuilder one = new StringBuilder();
            try {
                heap(one, o);
                sb.append(one);
            } catch (Throwable t) {
                sb.append("{\\"t\\":\\"?\\",\\"items\\":[]}");
            }
        }
        sb.append('}');
        if (note != null) {
            sb.append(",\\"note\\":");
            str(sb, note);
        }
        sb.append('}');
        queue = null;
        queued = null;
        return sb.toString();
    }

    /** A value: shown as it is, or a reference to an object in the heap. */
    private static void value(StringBuilder sb, Object v, String prim) {
        String shown = primitive(v, prim);
        if (shown != null) {
            prim(sb, primType(v, prim), shown);
            return;
        }
        if (!queued.containsKey(v) && queue.size() >= OBJECTS) {
            String type = typeName(v);
            prim(sb, type, type);
            return;
        }
        Integer id = ids.get(v);
        if (id == null) {
            id = Integer.valueOf(ids.size() + 1);
            ids.put(v, id);
        }
        if (!queued.containsKey(v)) {
            queued.put(v, Boolean.TRUE);
            queue.add(v);
        }
        sb.append("{\\"k\\":\\"r\\",\\"id\\":").append(id.intValue()).append('}');
    }

    /** Object's own toString (Name@1b6d3586) says nothing a student can use. */
    private static boolean identityText(String text) {
        int at = text.lastIndexOf('@');
        if (at <= 0 || at == text.length() - 1) return false;
        for (int i = at + 1; i < text.length(); i++) {
            if (Character.digit(text.charAt(i), 16) < 0) return false;
        }
        return text.indexOf(' ') < 0;
    }

    private static void prim(StringBuilder sb, String type, String shown) {
        sb.append("{\\"k\\":\\"p\\",\\"t\\":");
        str(sb, type);
        sb.append(",\\"v\\":");
        str(sb, shown);
        sb.append('}');
    }

    /** Objects that go in the heap: arrays, collections, maps and the program's own classes. */
    private static boolean boxed(Object v) {
        return v instanceof __McFields || v instanceof Object[] || v instanceof int[] || v instanceof long[]
            || v instanceof double[] || v instanceof float[] || v instanceof short[] || v instanceof byte[]
            || v instanceof char[] || v instanceof boolean[] || v instanceof java.util.Map
            || v instanceof java.util.Collection;
    }

    /** How a value is shown when it is not an object in the heap, or null when it is one. */
    private static String primitive(Object v, String prim) {
        if (v == null) return "null";
        if (boxed(v)) return null;
        if (v instanceof String) return quote((String) v, '"');
        if (v instanceof Character) return quote(String.valueOf(v), '\\'');
        if (v instanceof Number || v instanceof Boolean) return String.valueOf(v);
        if (v instanceof Enum) return ((Enum<?>) v).name();
        String text;
        try {
            text = String.valueOf(v);
        } catch (Throwable t) {
            return typeName(v);
        }
        if (text == null || identityText(text)) return typeName(v);
        return shorten(text);
    }

    private static String primType(Object v, String prim) {
        if (prim != null) return prim;
        if (v == null) return "null";
        if (v instanceof Integer) return "int";
        if (v instanceof Long) return "long";
        if (v instanceof Double) return "double";
        if (v instanceof Float) return "float";
        if (v instanceof Short) return "short";
        if (v instanceof Byte) return "byte";
        if (v instanceof Character) return "char";
        if (v instanceof Boolean) return "boolean";
        return typeName(v);
    }

    private static String describe(Object v, String prim) {
        String shown = primitive(v, prim);
        return shown != null ? shown : typeName(v);
    }

    private static void heap(StringBuilder sb, Object o) {
        sb.append("{\\"t\\":");
        if (o instanceof __McFields) {
            __McFields f = (__McFields) o;
            str(sb, f.__mcType());
            sb.append(",\\"attrs\\":[");
            Object[] pairs = f.__mcFields();
            for (int i = 0; i + 1 < pairs.length; i += 2) {
                if (i > 0) sb.append(',');
                sb.append('[');
                str(sb, String.valueOf(pairs[i]));
                sb.append(',');
                value(sb, pairs[i + 1], null);
                sb.append(']');
            }
            sb.append("]}");
            return;
        }
        if (o instanceof java.util.Map) {
            str(sb, typeName(o));
            sb.append(",\\"entries\\":[");
            int n = 0;
            int size = ((java.util.Map<?, ?>) o).size();
            for (java.util.Map.Entry<?, ?> e : ((java.util.Map<?, ?>) o).entrySet()) {
                if (n == ITEMS) break;
                if (n++ > 0) sb.append(',');
                sb.append('[');
                value(sb, e.getKey(), null);
                sb.append(',');
                value(sb, e.getValue(), null);
                sb.append(']');
            }
            sb.append(']');
            more(sb, size - n);
            sb.append('}');
            return;
        }
        str(sb, typeName(o));
        sb.append(",\\"items\\":[");
        int total;
        int n = 0;
        if (o instanceof java.util.Collection) {
            total = ((java.util.Collection<?>) o).size();
            for (Object item : (java.util.Collection<?>) o) {
                if (n == ITEMS) break;
                if (n++ > 0) sb.append(',');
                value(sb, item, null);
            }
        } else {
            total = length(o);
            for (; n < total && n < ITEMS; n++) {
                if (n > 0) sb.append(',');
                value(sb, element(o, n), elementType(o));
            }
        }
        sb.append(']');
        more(sb, total - n);
        sb.append('}');
    }

    private static Object element(Object a, int i) {
        if (a instanceof int[]) return Integer.valueOf(((int[]) a)[i]);
        if (a instanceof long[]) return Long.valueOf(((long[]) a)[i]);
        if (a instanceof double[]) return Double.valueOf(((double[]) a)[i]);
        if (a instanceof float[]) return Float.valueOf(((float[]) a)[i]);
        if (a instanceof short[]) return Short.valueOf(((short[]) a)[i]);
        if (a instanceof byte[]) return Byte.valueOf(((byte[]) a)[i]);
        if (a instanceof char[]) return Character.valueOf(((char[]) a)[i]);
        if (a instanceof boolean[]) return Boolean.valueOf(((boolean[]) a)[i]);
        return ((Object[]) a)[i];
    }

    private static int length(Object a) {
        if (a instanceof int[]) return ((int[]) a).length;
        if (a instanceof long[]) return ((long[]) a).length;
        if (a instanceof double[]) return ((double[]) a).length;
        if (a instanceof float[]) return ((float[]) a).length;
        if (a instanceof short[]) return ((short[]) a).length;
        if (a instanceof byte[]) return ((byte[]) a).length;
        if (a instanceof char[]) return ((char[]) a).length;
        if (a instanceof boolean[]) return ((boolean[]) a).length;
        return ((Object[]) a).length;
    }

    private static String elementType(Object a) {
        if (a instanceof int[]) return "int";
        if (a instanceof long[]) return "long";
        if (a instanceof double[]) return "double";
        if (a instanceof float[]) return "float";
        if (a instanceof short[]) return "short";
        if (a instanceof byte[]) return "byte";
        if (a instanceof char[]) return "char";
        if (a instanceof boolean[]) return "boolean";
        return null;
    }

    private static void more(StringBuilder sb, int more) {
        if (more > 0) sb.append(",\\"more\\":").append(more);
    }

    private static String typeName(Object v) {
        if (v instanceof __McFields) {
            try {
                return ((__McFields) v).__mcType();
            } catch (Throwable t) {
                return "Object";
            }
        }
        // TeaVM's getSimpleName() throws for an array class, so arrays are named here.
        String element = elementType(v);
        if (element != null) return element + "[]";
        try {
            if (v instanceof Object[]) return simpleName(v.getClass().getComponentType()) + "[]";
            if (v instanceof Enum) return simpleName(((Enum<?>) v).getDeclaringClass());
            return simpleName(v.getClass());
        } catch (Throwable t) {
            return v instanceof Object[] ? "Object[]" : "Object";
        }
    }

    private static String simpleName(Class<?> c) {
        if (c == null) return "Object";
        if (c.isArray()) return simpleName(c.getComponentType()) + "[]";
        String name = c.getSimpleName();
        return name == null || name.isEmpty() ? "Object" : name;
    }

    private static void safeValue(StringBuilder sb, Object v, String prim) {
        StringBuilder one = new StringBuilder();
        try {
            value(one, v, prim);
            sb.append(one);
        } catch (Throwable t) {
            sb.append("{\\"k\\":\\"p\\",\\"t\\":\\"?\\",\\"v\\":\\"?\\"}");
        }
    }

    private static String shorten(String s) {
        return s.length() > CHARS ? s.substring(0, CHARS) + "…" : s;
    }

    private static String quote(String s, char q) {
        StringBuilder sb = new StringBuilder(s.length() + 2);
        sb.append(q);
        for (int i = 0; i < s.length() && i < CHARS; i++) {
            char c = s.charAt(i);
            if (c == '\\\\') sb.append("\\\\\\\\");
            else if (c == '\\n') sb.append("\\\\n");
            else if (c == '\\r') sb.append("\\\\r");
            else if (c == '\\t') sb.append("\\\\t");
            else {
                if (c == q) sb.append('\\\\');
                sb.append(c);
            }
        }
        if (s.length() > CHARS) sb.append('…');
        sb.append(q);
        return sb.toString();
    }

    /** A JSON string. */
    private static void str(StringBuilder sb, String s) {
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\\\') sb.append('\\\\').append(c);
            else if (c < 32 || c == 0x2028 || c == 0x2029) {
                String hex = Integer.toHexString(c);
                sb.append("\\\\u");
                for (int k = hex.length(); k < 4; k++) sb.append('0');
                sb.append(hex);
            } else sb.append(c);
        }
        sb.append('"');
    }
}
`;
}
