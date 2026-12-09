/**
 * tkinter and turtle in the Python worker, under native Python: the bootstrap (TK_SETUP) and the
 * package with MultiCoder's own `_coder_tk_host`, which answers sizes and dialogs itself and never
 * waits for the page. A fake `_ide` module stands in for the worker's JavaScript side: it records
 * the drawing and hands out the clicks and keys a test scripts. Skipped without Python 3.11+.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { TK_DIR, TK_SETUP, usesTk } from '../src/workers/python/tk/setup';
import { TK_FILES } from '../src/workers/python/tk/sources';

const version = spawnSync('python', ['-c', 'import sys; print(sys.version_info >= (3, 11))'], { encoding: 'utf-8' });
const havePython = version.status === 0 && version.stdout.trim() === 'True';

const dir = mkdtempSync(join(tmpdir(), 'mc-tk-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const HARNESS = String.raw`
import sys, types, json, io, os
spec = json.load(open(sys.argv[1], encoding='utf-8'))
sent = []
events = list(spec['events'])
sleeps = []
ide = types.ModuleType('_ide')
ide.tk_flush = lambda ops: sent.append(json.loads(ops))
ide.tk_poll = lambda: json.dumps([events.pop(0)]) if events else ''
ide.tk_sleep = lambda ms: sleeps.append(ms)
ide.echo = lambda s: sys.stdout.write(s)
sys.modules['_ide'] = ide
sys.stdin = io.StringIO(spec['input'])
sys.path.insert(0, os.getcwd())
g = {'__mc_tk_files__': spec['files'], '__mc_turtle__': spec['turtle']}
exec(compile(spec['setup'], '<setup>', 'exec'), g)
ns = {'__name__': '__main__'}
exec(compile(spec['code'], 'main.py', 'exec'), ns)
looped = g['_ide_tk_wants_loop']()
turns = 0
if looped:
    while turns < 200:
        turns += 1
        if g['_ide_tk_step']() < 0:
            break
g['_ide_tk_end']()
sys.stdout.flush()
result = {'looped': looped, 'turns': turns, 'ops': [op for b in sent for op in b], 'sleeps': len(sleeps), 'probe': ns.get('probe')}
sys.stderr.write('\n@@RESULT@@' + json.dumps(result))
`;

interface Result {
  looped: boolean;
  turns: number;
  ops: unknown[][];
  sleeps: number;
  probe: unknown;
}

let n = 0;
function run(code: string, opts: { input?: string; events?: unknown[] } = {}): { out: string; err: string; result: Result } {
  const root = join(dir, `run${n++}`);
  const spec = {
    setup: TK_SETUP.replace(JSON.stringify(TK_DIR), JSON.stringify(join(root, 'tk').replace(/\\/g, '/'))),
    files: JSON.stringify(TK_FILES),
    turtle: usesTk(code) === 'turtle',
    code,
    input: opts.input ?? '',
    events: opts.events ?? [],
  };
  const specPath = join(dir, `spec${n}.json`);
  writeFileSync(specPath, JSON.stringify(spec));
  writeFileSync(join(dir, 'harness.py'), HARNESS);
  const p = spawnSync('python', ['-X', 'utf8', join(dir, 'harness.py'), specPath], { encoding: 'utf-8', cwd: dir });
  const [err, json] = p.stderr.replace(/\r\n/g, '\n').split('\n@@RESULT@@');
  if (!json) throw new Error(`harness failed:\n${p.stderr}\n${p.stdout}`);
  return { out: p.stdout.replace(/\r\n/g, '\n'), err: err ?? '', result: JSON.parse(json) as Result };
}

describe('usesTk', () => {
  it('finds tkinter and turtle imports, in any of the program files', () => {
    expect(usesTk('import turtle\n')).toBe('turtle');
    expect(usesTk('from turtle import *')).toBe('turtle');
    expect(usesTk('import tkinter as tk')).toBe('tk');
    expect(usesTk('from tkinter import messagebox')).toBe('tk');
    expect(usesTk('print("turtle")\n# import turtle is a comment? no: it is not at the start')).toBeNull();
    expect(usesTk('print(1)', 'import turtle')).toBe('turtle');
  });
});

describe.skipIf(!havePython)('tkinter in the worker (native Python)', () => {
  it('opens turtle at its own size, centred, and finishes when the drawing is done', () => {
    const { result, err } = run(`
import turtle
t = turtle.Turtle()
t.forward(100)
t.left(90)
t.forward(50)
s = turtle.Screen()
probe = [s.window_width(), s.window_height(), s.cv._canvas.winfo_width(), s.cv._canvas.winfo_height()]
turtle.done()
`);
    expect(err).toBe('');
    // 683x576 is half the width and three quarters of the height of the 1366x768 screen; the
    // canvas fills it, less its one-pixel grid padding (the scroll bars are not needed).
    expect(result.probe).toEqual([683, 576, 681, 574]);
    const views = result.ops.filter((op) => op[0] === 'cvview');
    const last = views[views.length - 1]!;
    // (0, 0) of the drawing is in the middle of the canvas.
    expect(Math.abs((last[2] as number) + 681 / 2)).toBeLessThan(6);
    expect(Math.abs((last[3] as number) + 574 / 2)).toBeLessThan(6);
    expect(result.ops.some((op) => op[0] === 'cvcreate' || op[0] === 'citem' || String(op[0]).startsWith('cv'))).toBe(true);
    expect(result.sleeps).toBeGreaterThan(0);
    expect(result.looped).toBe(false);
  });

  it('answers textinput and numinput from the Test Input, as input() would', () => {
    const { out, result } = run(
      `
import turtle
s = turtle.Screen()
name = s.textinput("Name", "What is your name?")
sides = s.numinput("Shape", "How many sides?")
missing = s.textinput("More", "Anything else?")
probe = [name, sides, missing]
`,
      { input: 'Ada\n6\n' },
    );
    expect(result.probe).toEqual(['Ada', 6, null]);
    expect(out).toContain('[Name] What is your name? Ada\n');
    expect(out).toContain('[Shape] How many sides? 6\n');
    expect(out).toContain('No more lines in the Test Input');
  });

  it('prints message boxes, and reads a question from the Test Input', () => {
    const { out, result } = run(
      `
from tkinter import messagebox
messagebox.showinfo("Hello", "Welcome!")
probe = [messagebox.askyesno("Quit", "Are you sure?"), messagebox.askyesno("Again", "Play again?")]
`,
      { input: 'no\ny\n' },
    );
    expect(out).toContain('[Hello] Welcome!\n');
    expect(result.probe).toEqual([false, true]);
  });

  it('keeps a window with key handlers working after the program ends', () => {
    const { result } = run(
      `
import turtle
t = turtle.Turtle()
s = turtle.Screen()
probe = []
def up():
    probe.append("up")
    t.forward(10)
    if len(probe) == 2:
        turtle.bye()
s.onkey(up, "Up")
s.listen()
turtle.done()
`,
      { events: [] },
    );
    // No keys arrive: the loop keeps turning (the test stops it after 200 turns).
    expect(result.looped).toBe(true);
    expect(result.turns).toBe(200);
  });

  it('delivers clicks to a button and ends when the window closes', () => {
    // Widget ids: Tk() is 1, the Label 2, the Button 3.
    const { out, result } = run(
      `
import tkinter as tk
root = tk.Tk()
root.title("Counter")
count = tk.IntVar(value=0)
label = tk.Label(root, textvariable=count, width=10)
label.pack(padx=10, pady=10)
def add():
    count.set(count.get() + 1)
    print("count", count.get())
button = tk.Button(root, text="Add one", command=add)
button.pack(fill="x")
probe = [label.winfo_reqwidth() > 50, button.winfo_width() == root.winfo_width()]
root.mainloop()
print("after mainloop")
`,
      { events: [{ t: 'cmd', w: 3 }, { t: 'cmd', w: 3 }, { t: 'close', w: 1 }] },
    );
    expect(result.probe).toEqual([true, true]);
    // mainloop() returns at once (the page's clicks cannot arrive while the program runs), then
    // the worker's loop delivers them.
    expect(out).toBe('after mainloop\ncount 1\ncount 2\n');
    expect(result.looped).toBe(true);
    expect(result.turns).toBe(3);
  });

  it('lays out grid weights and place', () => {
    const { result } = run(`
import tkinter as tk
root = tk.Tk()
root.geometry("400x300")
root.columnconfigure(1, weight=1)
root.rowconfigure(0, weight=1)
a = tk.Frame(root, width=100, height=50)
a.grid(row=0, column=0, sticky="ns")
b = tk.Canvas(root, highlightthickness=0, bd=0)
b.grid(row=0, column=1, sticky="nsew")
c = tk.Frame(root)
c.place(relx=0.5, rely=0.5, relwidth=0.5, height=20, anchor="center")
probe = [a.winfo_height(), b.winfo_width(), b.winfo_height(), b.winfo_x(), c.winfo_width(), c.winfo_x(), c.winfo_y()]
`);
    expect(result.probe).toEqual([300, 300, 300, 100, 200, 100, 140]);
  });
});
