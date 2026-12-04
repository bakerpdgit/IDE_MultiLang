import { describe, expect, it } from 'vitest';
import { FileSet, isText, validFileName } from '../src/ide/files';

const b = (s: string) => new TextEncoder().encode(s);
const names = (fs: FileSet) => fs.files.map((f) => `${f.name}:${f.badge ?? '-'}${f.keep ? ':keep' : ''}`);

describe('FileSet', () => {
  it('marks what a run created, changed and deleted, and gives the result to the next run', () => {
    const fs = new FileSet();
    fs.put('a.txt', b('a'));
    fs.put('b.txt', b('b'));
    fs.put('c.txt', b('c'));
    fs.applyRun([
      { name: 'a.txt', data: b('a') },
      { name: 'b.txt', data: b('B') },
      { name: 'out.txt', data: b('o') },
    ]);
    expect(names(fs)).toEqual(['a.txt:-', 'b.txt:changed', 'c.txt:deleted', 'out.txt:new']);
    // A deleted file is shown, but not given to the next run.
    expect(fs.forRun().map((f) => f.name)).toEqual(['a.txt', 'b.txt', 'out.txt']);
    fs.applyRun(fs.forRun());
    expect(names(fs)).toEqual(['a.txt:-', 'b.txt:-', 'out.txt:-']);
  });

  it('reports kept files when a run changes or deletes them, and not otherwise', () => {
    const fs = new FileSet();
    let saves = 0;
    fs.onKeptChange = () => saves++;
    fs.put('k.txt', b('1'), true);
    fs.put('s.txt', b('1'));
    const after = saves;
    fs.applyRun([{ name: 'k.txt', data: b('1') }, { name: 's.txt', data: b('2') }]);
    expect(saves).toBe(after); // nothing kept changed
    fs.applyRun([{ name: 'k.txt', data: b('2') }, { name: 's.txt', data: b('2') }]);
    expect(saves).toBe(after + 1);
    expect(fs.kept().map((f) => f.name)).toEqual(['k.txt']);
  });

  it('put revives a deleted file and remove drops files', () => {
    const fs = new FileSet();
    fs.put('x.txt', b('x'));
    fs.applyRun([]);
    expect(names(fs)).toEqual(['x.txt:deleted']);
    fs.put('x.txt', b('y'));
    expect(names(fs)).toEqual(['x.txt:-']);
    fs.remove(['x.txt']);
    expect(fs.files).toEqual([]);
  });
});

describe('file names and text', () => {
  it('accepts ordinary names and refuses unusable ones', () => {
    expect(validFileName('data.txt')).toBeNull();
    expect(validFileName('in/data.csv')).toBeNull();
    for (const bad of ['', '   ', '../x', 'a/../b', 'a:b', 'x?.txt', 'a'.repeat(121)]) expect(validFileName(bad)).not.toBeNull();
  });

  it('tells text from binary', () => {
    expect(isText(b('héllo\n'))).toBe(true);
    expect(isText(new Uint8Array([104, 0, 105]))).toBe(false);
    expect(isText(new Uint8Array([0xff, 0xfe, 0x41]))).toBe(false);
    // A multi-byte character cut by the 8 KB sample is still text.
    expect(isText(b('a'.repeat(8191) + 'é'))).toBe(true);
  });
});
