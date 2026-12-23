import { describe, expect, it } from 'vitest';
import { ProgramHistory, previewOf, timeLabel, trim, type HistoryItem } from '../src/ide/history/store';
import { memoryStore } from '../src/ide/storage';

const item = (id: string, time: number, more: Partial<HistoryItem> = {}): HistoryItem => ({ id, lang: 'python', time, used: time, preview: id, ...more });
const program = (code: string) => ({ code, input: '', files: [], breakpoints: [] });

describe('the history', () => {
  it('drops the oldest, but never the program on screen', () => {
    const items = [item('a', 1), item('c', 3), item('b', 2)];
    expect(trim(items, 2).kept.map((x) => x.id)).toEqual(['c', 'b']);
    expect(trim(items, 1, 'a').kept.map((x) => x.id)).toEqual(['c', 'a']);
  });

  it('deletes a dropped program from the store, and keeps what a second tab added', async () => {
    const store = memoryStore();
    const [one, two] = [new ProgramHistory(store, 'p'), new ProgramHistory(store, 'p')];
    await one.load([]);
    await two.load([]);
    for (let i = 1; i <= 10; i++) await one.save({ id: `a${i}`, lang: 'python', time: i }, program(`x = ${i}`));
    await two.save({ id: 'b', lang: 'java', time: 99 }, program('y'));
    await one.save({ id: 'a10', lang: 'python', time: 100 }, program('z'));
    expect(one.items.slice(0, 2).map((x) => x.id)).toEqual(['a10', 'b']);
    await one.setKeep(10);
    expect(one.items).toHaveLength(10);
    expect(await one.read('a1')).toBeUndefined();
    expect((await two.read('a10'))?.code).toBe('z');
  });

  it('keeps a shared program as it was shared until the program goes', async () => {
    const store = memoryStore();
    const h = new ProgramHistory(store, 'p');
    await h.load([]);
    const it = { id: 's', lang: 'python' as const, time: 1, shared: { key: 'k', what: 'w', original: true } };
    await h.saveShared(it, program('given'));
    await h.save(it, program('changed'));
    expect((await h.read('s'))?.code).toBe('changed');
    expect((await h.readOriginal('s'))?.code).toBe('given');
    await h.remove('s');
    expect(await h.readOriginal('s')).toBeUndefined();
  });

  it('takes in the programs saved before there was a history, once', async () => {
    const store = memoryStore();
    await store.set('p:lang', 'java');
    await store.set('p:input', '7');
    await store.set('p:code:python', 'print(1)');
    await store.set('p:code:java', 'mine');
    await store.set('p:code:vb', 'starter');
    const h = new ProgramHistory(store, 'p');
    await h.load([['python', ''], ['java', ''], ['vb', 'starter']]);
    expect(h.items.map((x) => x.lang)).toEqual(['java', 'python']);
    expect(await h.read(h.items[1]!.id)).toMatchObject({ code: 'print(1)', input: '7' });
    for (const x of h.items) await h.remove(x.id);
    const again = new ProgramHistory(store, 'p');
    await again.load([['python', '']]);
    expect(again.items).toEqual([]);
  });

  it('goes back to the program last used in a language', async () => {
    const h = new ProgramHistory(memoryStore(), 'p');
    h.items = [item('new', 9, { used: 1 }), item('old', 2, { used: 5 }), item('java', 3, { lang: 'java', used: 8 })];
    expect(h.latest('python')?.id).toBe('old');
    expect(h.latest('cpp')).toBeUndefined();
  });
});

it('a program is known by its first line that says something', () => {
  expect(previewOf('import math\nfrom x import y\n\n# Bubble sort\nprint(1)')).toBe('# Bubble sort');
  expect(previewOf('import java.util.*;\n\npublic class Main {\n    public static void main(String[] args) {\n        int total = 0;')).toBe('int total = 0;');
  expect(previewOf('#include <iostream>\nusing namespace std;\nint main() {\n  cout << 1;')).toBe('cout << 1;');
  expect(previewOf('Imports System\nModule Program\n    Sub Main()\n        Console.WriteLine(1)')).toBe('Console.WriteLine(1)');
  expect(previewOf('import math')).toBe('import math');
  expect(previewOf('')).toBe('Empty program');
});

it('times are given by day', () => {
  const now = new Date(2026, 11, 23, 15, 0).getTime();
  expect(timeLabel(new Date(2026, 11, 23, 0, 5).getTime(), now)).toMatch(/^Today /);
  expect(timeLabel(new Date(2026, 11, 22, 23, 59).getTime(), now)).toMatch(/^Yesterday /);
  expect(timeLabel(new Date(2025, 11, 22).getTime(), now)).toContain('2025');
  expect(timeLabel(100, now)).toBe('Earlier');
});
