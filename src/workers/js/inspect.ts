/**
 * console.log's formatting, close enough to Node's util.inspect / util.format for what students
 * print: strings bare at the top level and quoted inside structures, `[ 1, 2, 3 ]`, `{ a: 1 }`,
 * Map(1) { 'a' => 1 }, Set(2) { 1, 2 }, class names, [Circular *1] as [Circular].
 */

const quote = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;

export function inspect(value: unknown, depth = 2, seen: Set<unknown> = new Set(), top = true): string {
  switch (typeof value) {
    case 'string':
      return top ? value : quote(value);
    case 'number':
      return Object.is(value, -0) ? '-0' : String(value);
    case 'bigint':
      return `${value}n`;
    case 'boolean':
    case 'undefined':
      return String(value);
    case 'symbol':
      return value.toString();
    case 'function': {
      const name = (value as { name?: string }).name;
      const isClass = /^class[\s{]/.test(Function.prototype.toString.call(value));
      return isClass ? `[class ${name || '(anonymous)'}]` : `[Function: ${name || '(anonymous)'}]`;
    }
  }
  if (value === null) return 'null';
  const obj = value as object;
  if (seen.has(obj)) return '[Circular]';
  if (obj instanceof Date) return isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString();
  if (obj instanceof RegExp) return String(obj);
  if (obj instanceof Error) return obj.stack ? String(obj.stack) : `${obj.name}: ${obj.message}`;
  if (depth < 0) return Array.isArray(obj) ? '[Array]' : '[Object]';
  seen.add(obj);
  try {
    const inner = (v: unknown) => inspect(v, depth - 1, seen, false);
    const wrap = (open: string, parts: string[], close: string, prefix = '') => {
      if (!parts.length) return `${prefix}${open}${close}`;
      const flat = `${prefix}${open} ${parts.join(', ')} ${close}`;
      if (flat.length <= 72 && !flat.includes('\n')) return flat;
      return `${prefix}${open}\n${parts.map((p) => '  ' + p.replace(/\n/g, '\n  ')).join(',\n')}\n${close}`;
    };
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      let holes = 0;
      const shown = Math.min(obj.length, 100);
      for (let i = 0; i < shown; i++) {
        if (!(i in obj)) {
          holes++;
          continue;
        }
        if (holes) parts.push(`<${holes} empty item${holes > 1 ? 's' : ''}>`), (holes = 0);
        parts.push(inner(obj[i]));
      }
      if (holes) parts.push(`<${holes} empty item${holes > 1 ? 's' : ''}>`);
      if (obj.length > shown) parts.push(`... ${obj.length - shown} more item${obj.length - shown > 1 ? 's' : ''}`);
      // Node prints long arrays of short numbers several to a line; one line is fine here.
      return wrap('[', parts, ']');
    }
    if (ArrayBuffer.isView(obj) && !(obj instanceof DataView)) {
      const arr = Array.from(obj as unknown as ArrayLike<number>).slice(0, 100);
      return wrap('[', arr.map((n) => inner(n)), ']', `${obj.constructor.name}(${(obj as unknown as ArrayLike<number>).length}) `);
    }
    if (obj instanceof Map) {
      return wrap('{', [...obj].slice(0, 100).map(([k, v]) => `${inner(k)} => ${inner(v)}`), '}', `Map(${obj.size}) `);
    }
    if (obj instanceof Set) {
      return wrap('{', [...obj].slice(0, 100).map((v) => inner(v)), '}', `Set(${obj.size}) `);
    }
    const proto = Object.getPrototypeOf(obj);
    const ctor = proto?.constructor?.name;
    const prefix = proto === null ? '[Object: null prototype] ' : ctor && ctor !== 'Object' ? `${ctor} ` : '';
    const parts = Object.keys(obj).map((k) => {
      const key = /^[A-Za-z_$][\w$]*$/.test(k) ? k : quote(k);
      return `${key}: ${inner((obj as Record<string, unknown>)[k])}`;
    });
    return wrap('{', parts, '}', prefix);
  } finally {
    seen.delete(obj);
  }
}

/** util.format: printf-style placeholders in a first string argument, then the rest inspected. */
export function format(...args: unknown[]): string {
  if (!args.length) return '';
  let rest = args;
  let head = '';
  if (typeof args[0] === 'string' && args[0].includes('%') && args.length > 1) {
    let i = 1;
    head = args[0].replace(/%([sdifjoOc%])/g, (m, c: string) => {
      if (c === '%') return '%';
      if (i >= args.length) return m;
      const v = args[i++];
      switch (c) {
        case 's':
          return typeof v === 'string' ? v : inspect(v, 1, new Set(), true);
        case 'd':
        case 'i': {
          const n = typeof v === 'bigint' ? v : Number(v);
          return c === 'i' && typeof n === 'number' ? String(Math.trunc(n)) : String(n);
        }
        case 'f':
          return String(parseFloat(String(v)));
        case 'j':
          try {
            return JSON.stringify(v);
          } catch {
            return '[Circular]';
          }
        case 'c':
          return '';
        default:
          return inspect(v, 4, new Set(), false);
      }
    });
    rest = args.slice(i);
    return [head, ...rest.map((a) => inspect(a))].join(' ');
  }
  return rest.map((a) => inspect(a)).join(' ');
}
