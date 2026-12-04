import type { Diagnostic } from '../../ide/runner/protocol';

/** clang's "main.cpp:3:5: error: message" lines, as editor diagnostics. */
export function parseClangLog(log: string, file = 'main.cpp'): Diagnostic[] {
  const out: Diagnostic[] = [];
  const name = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^(?:\\./)?${name}:(\\d+):(\\d+): (error|warning|fatal error): (.*)$`, 'gm');
  for (let m: RegExpExecArray | null; (m = re.exec(log)); ) {
    out.push({ line: Number(m[1]), col: Number(m[2]), severity: m[3] === 'warning' ? 'warning' : 'error', message: m[4]! });
  }
  return out;
}
