import { describe, expect, it, vi } from 'vitest';
import { fileName, onRequestGet } from '../functions/api/drive/[id].ts';
import { codeLink, embedCode, hostedLink, languageOfFile, readLink, shareId, sourceAddress, unpackExtras, unpackProgram, type ShareLink, type Source } from '../src/site/share/links';
import { parseDriveAddress, parseGistAddress, parseRepoAddress } from '../src/site/share/sources';

const SITE = 'https://ide.test/';
const read = (link: string) => {
  const u = new URL(link);
  return readLink(u.search, u.hash);
};
const ID = 'e4c49b98b24772a9ec13b4ad350d1b4c';

describe('a link with the program inside', () => {
  const program = { lang: 'csharp' as const, code: 'Console.WriteLine("£ → 🐍");\n', input: '3\n4', files: [['data.txt', 'a,b\n']] as [string, string][] };

  it('gives back the program, its input and its files', async () => {
    const link = await codeLink(SITE, program);
    expect(link).toMatch(/^https:\/\/ide\.test\/#code=[\w-]+$/);
    const back = read(link);
    expect(back?.kind).toBe('code');
    expect(await unpackProgram((back as { payload: string }).payload)).toEqual(program);
  });

  it('may be for an iframe', async () => {
    const link = await codeLink(SITE, program, true);
    expect(new URL(link).searchParams.has('embed')).toBe(true);
    expect(read(link)?.kind).toBe('code');
  });

  it('says so when it was cut short, or is not one at all', async () => {
    const link = await codeLink(SITE, program);
    await expect(unpackProgram(link.split('#code=')[1]!.slice(0, -12))).rejects.toThrow(/damaged/);
    await expect(unpackProgram('hello')).rejects.toThrow(/damaged/);
  });

  it('refuses a small link that unpacks to something enormous', async () => {
    const link = await codeLink(SITE, { lang: 'python', code: ' '.repeat(5_000_000) });
    expect(link.length).toBeLessThan(10_000);
    await expect(unpackProgram(link.split('#code=')[1]!)).rejects.toThrow();
  });
});

describe('a link to a hosted file', () => {
  const sources: Source[] = [
    { kind: 'gist', user: 'ann-b', id: ID, file: 'my prog & more+.py' },
    { kind: 'github', path: 'ann/c-plus.plus/feature/x/src/a b#1.cpp' },
    { kind: 'drive', id: '1AbC_def-GHIJKLMNOP', name: 'Main.java' },
  ];
  it.each(sources)('survives being written and read: $kind', async (source) => {
    for (const embed of [false, true]) expect(read(await hostedLink(SITE, source, 'vb', {}, embed))).toEqual({ kind: 'hosted', source, lang: 'vb', extras: undefined });
  });

  it('carries the Test Input beside it', async () => {
    const back = read(await hostedLink(SITE, sources[0]!, 'python', { input: '42' })) as { extras: string };
    expect(await unpackExtras(back.extras)).toEqual({ input: '42', files: [] });
  });

  it('takes the language from the file name when the link names none', () => {
    expect(readLink('?github=a/b/main/x/Prog.vb', '')).toMatchObject({ lang: 'vb' });
    expect(readLink('?lang=cobol&github=a/b/main/x.js', '')).toMatchObject({ lang: 'javascript' });
  });

  it('fetches only from the three places', () => {
    expect(sourceAddress(sources[0]!, SITE)).toBe(`https://gist.githubusercontent.com/ann-b/${ID}/raw/my%20prog%20%26%20more%2B.py`);
    expect(sourceAddress(sources[1]!, SITE)).toBe('https://raw.githubusercontent.com/ann/c-plus.plus/feature/x/src/a%20b%231.cpp');
    expect(sourceAddress(sources[2]!, SITE)).toBe('https://ide.test/api/drive/1AbC_def-GHIJKLMNOP');
    for (const q of ['?drive=../../x', '?github=a/b/main', '?github=a/b/main/../../../c/d.py', '?gist=a/zzz/x.py', '?lang=python', '']) expect(readLink(q, '')).toBeNull();
  });

  it('has a storage namespace of its own, the same each time', async () => {
    const ids = await Promise.all(sources.map(async (s) => shareId(read(await hostedLink(SITE, s, 'python')) as ShareLink)));
    expect(new Set(ids).size).toBe(3);
    // The same file with other input, or in an iframe, is still the same program.
    expect(shareId(read(await hostedLink(SITE, sources[0]!, 'python', { input: 'x' }, true)) as ShareLink)).toBe(ids[0]);
  });
});

it('embed code is escaped HTML', () => {
  expect(embedCode('https://ide.test/?embed&lang=vb&drive=x', 'a "b"')).toContain('src="https://ide.test/?embed&amp;lang=vb&amp;drive=x" title="a &quot;b&quot;"');
});

it('file names give languages', () => {
  expect(['a.py', 'A.JAVA', 'x.cc', 'Program.cs', 'p.vb', 'n.mjs', 'notes.txt', 'README'].map(languageOfFile)).toEqual(['python', 'java', 'cpp', 'csharp', 'vb', 'javascript', null, null]);
});

describe('addresses people paste', () => {
  it('gists', () => {
    expect(parseGistAddress(' @ann ')).toEqual({ user: 'ann' });
    expect(parseGistAddress('https://gist.github.com/ann')).toEqual({ user: 'ann' });
    for (const a of [`https://gist.github.com/ann/${ID}`, `gist.github.com/${ID}#file-x-py`, ID]) expect(parseGistAddress(a)).toEqual({ id: ID });
    expect(parseGistAddress(`https://gist.githubusercontent.com/ann/${ID}/raw/${ID}00000000/x.py`)).toEqual({ id: ID, file: { user: 'ann', name: 'x.py' } });
    expect(parseGistAddress('https://example.com/x')).toBeNull();
    expect(parseGistAddress('')).toBeNull();
  });
  it('repositories', () => {
    expect(parseRepoAddress('ann')).toEqual({ user: 'ann' });
    expect(parseRepoAddress('https://github.com/ann')).toEqual({ user: 'ann' });
    expect(parseRepoAddress('ann/work')).toMatchObject({ repo: 'work', path: '', isFile: false });
    expect(parseRepoAddress('https://github.com/ann/work.git')).toMatchObject({ user: 'ann', repo: 'work', path: '' });
    expect(parseRepoAddress('github.com/ann/work/tree/dev/week%201')).toMatchObject({ branch: 'dev', path: 'week 1', isFile: false });
    expect(parseRepoAddress('https://github.com/ann/work/blob/main/a/b.py#L3')).toEqual({ user: 'ann', repo: 'work', branch: 'main', path: 'a/b.py', isFile: true });
    expect(parseRepoAddress('https://raw.githubusercontent.com/ann/work/refs/heads/main/b.py')).toMatchObject({ branch: 'main', path: 'b.py', isFile: true });
    expect(parseRepoAddress('https://gitlab.com/ann/work')).toBeNull();
  });
  it('Drive', () => {
    const id = '1AbC_def-GHIJKLMNOP';
    for (const a of [`https://drive.google.com/file/d/${id}/view?usp=sharing`, `https://drive.google.com/open?id=${id}`, `https://drive.google.com/uc?export=download&id=${id}`]) expect(parseDriveAddress(a)).toEqual({ id });
    expect(parseDriveAddress(`https://docs.google.com/document/d/${id}/edit`)).toMatchObject({ problem: expect.stringMatching(/Google Doc/) });
    expect(parseDriveAddress(`https://drive.google.com/drive/folders/${id}`)).toMatchObject({ problem: expect.stringMatching(/folder/) });
    expect(parseDriveAddress('https://dropbox.com/x')).toMatchObject({ problem: expect.stringMatching(/not a Google Drive link/) });
  });
});

describe('the Drive function', () => {
  const ask = (id: string, upstream?: Response) => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => upstream ?? new Response('', { status: 500 }));
    return onRequestGet({ request: new Request(`https://ide.test/api/drive/${id}`), params: { id } }).then((r) => {
      const calls = fetched.mock.calls.length;
      fetched.mockRestore();
      return { r, calls };
    });
  };
  const from = (url: string, body: BodyInit, init: ResponseInit = {}) => Object.defineProperty(new Response(body, init), 'url', { value: url });
  const id = '1AbC_def-GHIJKLMNOP';

  it('passes on a shared file and its name, never as a page', async () => {
    const { r } = await ask(id, new Response('print(1)', { headers: { 'Content-Disposition': `attachment; filename="x.py"; filename*=UTF-8''caf%C3%A9.py` } }));
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('print(1)');
    expect(decodeURIComponent(r.headers.get('X-File-Name')!)).toBe('café.py');
    expect(r.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
  it('tells a sign-in page, a missing file and one too large apart', async () => {
    expect((await ask(id, from('https://accounts.google.com/v3/signin', '<html>'))).r.status).toBe(403);
    expect((await ask(id, new Response('', { status: 404 }))).r.status).toBe(404);
    expect((await ask(id, from('https://drive.usercontent.google.com/download', '<html>virus scan'))).r.status).toBe(413);
    expect((await ask(id, new Response('x'.repeat(500_001), { headers: { 'Content-Disposition': 'attachment' } }))).r.status).toBe(413);
  });
  it('asks nothing of anywhere for an id that is not one', async () => {
    const { r, calls } = await ask('..%2Fevil.test');
    expect([r.status, calls]).toEqual([400, 0]);
  });
  it('reads a plain file name', () => expect(fileName('attachment; filename="Main.java"')).toBe('Main.java'));
});
