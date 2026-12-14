/**
 * Instruments a JavaScript program so it records a trace as it runs. Calls are spliced into the
 * original text rather than regenerating it, and every insertion is on the line it belongs to, so
 * line numbers in errors and in the trace stay those of the student's own file.
 *
 * - before each statement: `__t(LINE, () => ({ get a() { return a }, ... }))`, a getter per
 *   variable visible in the current function, read when a step is recorded (one in its temporal
 *   dead zone throws, and is left out);
 * - each function body: `__enter("name"); try { … } finally { __exit() }`;
 * - each `return x`: `return __r(LINE, x)`, which records the value being returned;
 * - a return step with no value, `__v(LINE, getter)`, before each bare `return;`, at the end of
 *   each function body (on its closing brace's line) and at the end of the program, so the last
 *   line's output and changes are seen;
 * - a single statement where a block could be (`if (a) b;`) gets braces, so it can be preceded.
 */
import { Parser, type Node, type Options } from 'acorn';

export const PARSE_OPTIONS: Options = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  allowReturnOutsideFunction: true,
  allowHashBang: true,
  locations: true,
};

// acorn's ESTree nodes, loosely: every node has a type and offsets; the rest is read by name.
type N = Node & { [key: string]: unknown; loc?: { start: { line: number }; end: { line: number } } };

interface Insert {
  at: number;
  text: string;
  seq: number;
}

interface Scope {
  fn: boolean;
  names: Set<string>;
}

const SKIP_NAMES = new Set(['arguments', 'eval', 'undefined', '__t', '__enter', '__exit', '__r', '__v']);

export function instrumentJs(code: string): string {
  const ast = Parser.parse(code, PARSE_OPTIONS) as unknown as N;
  const inserts: Insert[] = [];
  let seq = 0;
  const insert = (at: number, text: string) => inserts.push({ at, text, seq: seq++ });
  const scopes: Scope[] = [];
  const line = (n: N) => n.loc?.start.line ?? 1;

  const visible = (): string[] => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (let i = scopes.length - 1; i >= 0; i--) {
      for (const name of scopes[i]!.names) {
        if (!seen.has(name) && !SKIP_NAMES.has(name)) {
          seen.add(name);
          names.push(name);
        }
      }
      if (scopes[i]!.fn) break;
    }
    return names.reverse();
  };

  const getter = (): string => {
    const names = visible();
    return `()=>({${names.map((n) => `get ${JSON.stringify(n)}(){return ${n}}`).join(',')}})`;
  };

  /** Names a pattern binds. */
  const patternNames = (p: N | null | undefined, into: Set<string>): void => {
    if (!p) return;
    switch (p.type) {
      case 'Identifier':
        into.add(p.name as string);
        break;
      case 'ObjectPattern':
        for (const prop of p.properties as N[]) patternNames((prop.type === 'RestElement' ? prop.argument : prop.value) as N, into);
        break;
      case 'ArrayPattern':
        for (const el of p.elements as (N | null)[]) patternNames(el, into);
        break;
      case 'RestElement':
        patternNames(p.argument as N, into);
        break;
      case 'AssignmentPattern':
        patternNames(p.left as N, into);
        break;
    }
  };

  /** `var` declarations and function declarations a function body hoists (not into nested functions). */
  const hoisted = (node: N | null | undefined, into: Set<string>, top: boolean): void => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'FunctionDeclaration') {
      if (node.id) into.add((node.id as N).name as string);
      return;
    }
    if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return;
    if (node.type === 'VariableDeclaration') {
      if (node.kind === 'var' || top) for (const d of node.declarations as N[]) patternNames(d.id as N, into);
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'type') continue;
      const v = node[key];
      if (Array.isArray(v)) for (const c of v) hoisted(c as N, into, false);
      else if (v && typeof v === 'object' && typeof (v as N).type === 'string') hoisted(v as N, into, false);
    }
  };

  /** let / const / class declared directly in a statement list. */
  const lexical = (body: N[], into: Set<string>): void => {
    for (const s of body) {
      if (s.type === 'VariableDeclaration' && s.kind !== 'var') for (const d of s.declarations as N[]) patternNames(d.id as N, into);
      else if (s.type === 'ClassDeclaration' && s.id) into.add((s.id as N).name as string);
      else if (s.type === 'FunctionDeclaration' && s.id) into.add((s.id as N).name as string);
    }
  };

  const statementList = (body: N[]): void => {
    const scope: Scope = { fn: false, names: new Set() };
    lexical(body, scope.names);
    scopes.push(scope);
    for (const s of body) {
      if (s.type === 'ExpressionStatement' && typeof s.directive === 'string') continue;
      if (s.type !== 'FunctionDeclaration' && s.type !== 'EmptyStatement') insert(s.start, `__t(${line(s)},${getter()});`);
      visit(s);
    }
    scopes.pop();
  };

  /** A statement in a position that takes one statement: brace it so it can be preceded. */
  const bodyStatement = (s: N | null | undefined): void => {
    if (!s) return;
    if (s.type === 'BlockStatement') return visit(s);
    insert(s.start, '{');
    statementList([s]);
    insert(s.end, '}');
  };

  const fn = (node: N, name: string): void => {
    const scope: Scope = { fn: true, names: new Set() };
    for (const p of node.params as N[]) patternNames(p, scope.names);
    if (node.type === 'FunctionExpression' && node.id) scope.names.add((node.id as N).name as string);
    for (const p of node.params as N[]) visit(p);
    const body = node.body as N;
    scopes.push(scope);
    const label = JSON.stringify(name);
    if (body.type === 'BlockStatement') {
      hoisted(body, scope.names, true);
      insert(body.start + 1, `__enter(${label});try{`);
      statementList(body.body as N[]);
      // The body's own let / const / class are in scope at its end too.
      lexical(body.body as N[], scope.names);
      insert(body.end - 1, `;__v(${body.loc?.end.line ?? line(body)},${getter()})`);
      insert(body.end - 1, '}finally{__exit()}');
    } else {
      // An expression body may be parenthesised (`() => ({ a: 1 })`), and acorn's node for it
      // leaves the parentheses out: wrap from just after the arrow to the end of the function.
      const arrow = code.lastIndexOf('=>', body.start) + 2;
      insert(arrow, `{__enter(${label});try{__t(${line(body)},${getter()});return __r(${line(body)},`);
      visit(body);
      insert(node.end, ')}finally{__exit()}}');
    }
    scopes.pop();
  };

  const nameOf = (node: N, parent?: N): string => {
    if (node.id) return (node.id as N).name as string;
    if (parent?.type === 'VariableDeclarator' && (parent.id as N).type === 'Identifier') return (parent.id as N).name as string;
    if ((parent?.type === 'MethodDefinition' || parent?.type === 'Property') && (parent.key as N).type === 'Identifier') return (parent.key as N).name as string;
    if (parent?.type === 'AssignmentExpression' && (parent.left as N).type === 'Identifier') return (parent.left as N).name as string;
    return node.type === 'ArrowFunctionExpression' ? '(arrow)' : '(anonymous)';
  };

  const visit = (node: N | null | undefined, parent?: N): void => {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
    switch (node.type) {
      case 'Program': {
        const scope: Scope = { fn: true, names: new Set() };
        hoisted(node, scope.names, true);
        scopes.push(scope);
        statementList(node.body as N[]);
        lexical(node.body as N[], scope.names);
        // The program's end: 0 is the line of its last step. On a line of its own, past any comment.
        insert(code.length, `\n;__v(0,${getter()})`);
        scopes.pop();
        return;
      }
      case 'BlockStatement':
        statementList(node.body as N[]);
        return;
      case 'StaticBlock':
        statementList(node.body as N[]);
        return;
      case 'SwitchCase':
        if (node.test) visit(node.test as N, node);
        statementList(node.consequent as N[]);
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        fn(node, nameOf(node, parent));
        return;
      case 'IfStatement':
        visit(node.test as N, node);
        bodyStatement(node.consequent as N);
        bodyStatement(node.alternate as N);
        return;
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        // A `let` in the head belongs to the loop's own scope.
        const scope: Scope = { fn: false, names: new Set() };
        const init = (node.init ?? node.left) as N | undefined;
        if (init?.type === 'VariableDeclaration' && init.kind !== 'var') for (const d of init.declarations as N[]) patternNames(d.id as N, scope.names);
        scopes.push(scope);
        for (const k of ['init', 'test', 'update', 'left', 'right']) visit(node[k] as N, node);
        bodyStatement(node.body as N);
        scopes.pop();
        return;
      }
      case 'WhileStatement':
      case 'DoWhileStatement':
        visit(node.test as N, node);
        bodyStatement(node.body as N);
        return;
      case 'LabeledStatement':
        // A label must stay directly on its loop.
        visit(node.body as N, node);
        return;
      case 'WithStatement':
        visit(node.object as N, node);
        bodyStatement(node.body as N);
        return;
      case 'ReturnStatement':
        if (node.argument) {
          const arg = node.argument as N;
          insert(arg.start, `__r(${line(node)},`);
          visit(arg, node);
          insert(arg.end, ')');
        } else insert(node.start, `__v(${line(node)},${getter()});`);
        return;
      case 'CatchClause': {
        const scope: Scope = { fn: false, names: new Set() };
        patternNames(node.param as N, scope.names);
        scopes.push(scope);
        visit(node.body as N, node);
        scopes.pop();
        return;
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'type') continue;
      const v = node[key];
      if (Array.isArray(v)) for (const c of v) visit(c as N, node);
      else if (v && typeof v === 'object') visit(v as N, node);
    }
  };

  visit(ast);
  inserts.sort((a, b) => a.at - b.at || a.seq - b.seq);
  let result = '';
  let pos = 0;
  for (const ins of inserts) {
    result += code.slice(pos, ins.at) + ins.text;
    pos = ins.at;
  }
  return result + code.slice(pos);
}
