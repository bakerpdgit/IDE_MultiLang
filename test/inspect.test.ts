import { describe, expect, it } from 'vitest';
import { format } from '../src/workers/js/inspect';

describe('console.log formatting', () => {
  it('prints like Node for the common cases', () => {
    expect(format('a', 1, true)).toBe('a 1 true');
    expect(format([1, 'x'])).toBe("[ 1, 'x' ]");
    expect(format({ a: 1 })).toBe('{ a: 1 }');
    expect(format('%d items', 3)).toBe('3 items');
    expect(format(null, undefined)).toBe('null undefined');
    expect(format(new Map([[1, 2]]))).toBe('Map(1) { 1 => 2 }');
  });

  it('survives cycles', () => {
    const o: Record<string, unknown> = {};
    o.self = o;
    expect(format(o)).toContain('Circular');
  });
});
