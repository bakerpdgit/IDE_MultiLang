import { describe, expect, it } from 'vitest';
import { parseClangLog } from '../src/workers/cpp/diagnostics';

describe('parseClangLog', () => {
  it('reads errors and warnings for main.cpp and ignores the rest', () => {
    const log = [
      "main.cpp:3:5: error: use of undeclared identifier 'x'",
      '    x = 1;',
      '    ^',
      "main.cpp:7:1: warning: control reaches end of non-void function [-Wreturn-type]",
      "/include/c++/v1/vector:12:1: note: in instantiation of something",
      '2 errors generated.',
    ].join('\n');
    expect(parseClangLog(log)).toEqual([
      { line: 3, col: 5, severity: 'error', message: "use of undeclared identifier 'x'" },
      { line: 7, col: 1, severity: 'warning', message: 'control reaches end of non-void function [-Wreturn-type]' },
    ]);
  });
});
