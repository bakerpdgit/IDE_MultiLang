/**
 * The Variables view of a trace step, as a debugger shows them: the call stack (click a frame to
 * see its variables and its line), that frame's locals, and the Global / Globals / Statics frame,
 * each value opening into what it refers to, as deep as the recorder looked. Values that changed
 * since the step before are highlighted.
 */
import { h } from '../dom';
import { GLOBAL_FRAMES, type HeapObject, type Frame as TraceFrame, type TraceStep, type Value } from './format';
import { sig } from './view';

export class Inspector {
  readonly el: HTMLElement;
  private stackList: HTMLElement;
  private locals: HTMLElement;
  private globals: HTMLElement;
  private globalsBox: HTMLElement;
  private localsTitle: HTMLElement;
  /** The frame chosen, counted from the innermost (0), so it stays chosen while stepping. */
  private chosen = 0;
  /** Paths opened by the viewer (frame:var/…), kept open from step to step. */
  private open = new Set<string>();
  private step: TraceStep | null = null;
  private prev: TraceStep | undefined;
  private lines: (number | undefined)[] = [];
  /** A frame was chosen: show its line (null: back to the step's own line). */
  onFrameLine: (line: number | null) => void = () => {};

  constructor() {
    this.stackList = h('ol', { class: 'mlide-insp-stack', 'aria-label': 'Call stack' });
    this.localsTitle = h('div', { class: 'mlide-trace-col-title' }, 'Locals');
    this.locals = h('div', { class: 'mlide-insp-tree', role: 'tree', 'aria-label': 'Local variables' });
    this.globals = h('div', { class: 'mlide-insp-tree', role: 'tree', 'aria-label': 'Global variables' });
    this.globalsBox = h('div', { class: 'mlide-insp-section' }, h('div', { class: 'mlide-trace-col-title' }, 'Globals'), this.globals);
    this.el = h(
      'div',
      { class: 'mlide-insp' },
      h('div', { class: 'mlide-insp-section mlide-insp-stack-box' }, h('div', { class: 'mlide-trace-col-title' }, 'Call stack'), this.stackList),
      h('div', { class: 'mlide-insp-vars' }, h('div', { class: 'mlide-insp-section' }, this.localsTitle, this.locals), this.globalsBox),
    );
  }

  clear(): void {
    this.step = null;
    this.chosen = 0;
    this.open.clear();
    this.stackList.replaceChildren();
    this.locals.replaceChildren();
    this.globals.replaceChildren();
  }

  /** `lines`: for each frame, the line it is on (a caller: the line of its call), when known. */
  show(step: TraceStep, prev?: TraceStep, lines: (number | undefined)[] = []): void {
    this.lines = lines;
    const depthChanged = this.step && this.step.frames.length !== step.frames.length;
    this.step = step;
    this.prev = prev;
    if (depthChanged) this.chosen = 0;
    this.render();
  }

  private render() {
    const step = this.step;
    if (!step) return;
    // Python's and JavaScript's Global frame is also where the top-level code runs, so it is the
    // bottom of the call stack; Statics and Globals (Java, C#, C++) only hold fields.
    const calls = step.frames.map((f, i) => ({ f, i })).filter(({ f }) => !GLOBAL_FRAMES.has(f.func) || f.func === 'Global');
    const glob = step.frames.find((f) => GLOBAL_FRAMES.has(f.func));
    if (this.chosen >= calls.length) this.chosen = 0;
    const inner = [...calls].reverse().map(({ f, i }) => ({ f, i, line: i === step.frames.length - 1 ? step.line : this.lines[i] }));
    this.stackList.replaceChildren(
      ...inner.map(({ f, line }, k) =>
        h('li', {},
          h('button', {
            class: `mlide-insp-frame${k === this.chosen ? ' mlide-insp-frame-on' : ''}`,
            'aria-pressed': String(k === this.chosen),
            title: k === 0 ? 'The running function' : 'A caller, waiting for the call above it',
            onclick: () => {
              this.chosen = k;
              this.render();
              this.onFrameLine(k === 0 ? null : (line ?? null));
            },
          }, h('span', { class: 'mlide-insp-func' }, f.func), line ? h('span', { class: 'mlide-insp-line' }, `line ${line}`) : null),
        ),
      ),
    );
    if (!inner.length) this.stackList.append(h('li', { class: 'mlide-frame-empty' }, 'no calls'));
    const pick = inner[this.chosen];
    this.localsTitle.textContent = !pick ? 'Locals' : pick.f === glob ? 'Globals (the top level)' : `Locals of ${pick.f.func}`;
    this.tree(this.locals, pick ? pick.f : null, pick ? `${pick.i}` : '');
    this.globalsBox.hidden = !glob || pick?.f === glob;
    if (glob) {
      (this.globalsBox.firstChild as HTMLElement).textContent = glob.func;
      this.tree(this.globals, glob, 'g');
    }
  }

  private before(frame: TraceFrame, name: string): string | undefined {
    const prev = this.prev;
    if (!prev || !this.step) return undefined;
    const pf = prev.frames.find((f, i) => f.func === frame.func && i === this.step!.frames.indexOf(frame)) ?? (GLOBAL_FRAMES.has(frame.func) ? prev.frames.find((f) => f.func === frame.func) : undefined);
    const v = pf?.vars.find(([n]) => n === name)?.[1];
    return v ? sig(v, prev.heap) : '';
  }

  private tree(box: HTMLElement, frame: TraceFrame | null, key: string) {
    const step = this.step!;
    if (!frame || !frame.vars.length) {
      box.replaceChildren(h('div', { class: 'mlide-frame-empty' }, 'no variables yet'));
      return;
    }
    box.replaceChildren(
      ...frame.vars.map(([name, v]) => {
        const b = this.before(frame, name);
        const changed = b !== undefined && b !== sig(v, step.heap);
        return this.node(name, v, `${key}:${name}`, changed, 0, new Set());
      }),
    );
  }

  /** One variable, field or item: a row, and (for a reference) its contents, built when opened. */
  private node(label: string, v: Value, path: string, changed: boolean, level: number, seen: ReadonlySet<number>): HTMLElement {
    const heap = this.step!.heap;
    const row = h('div', { class: `mlide-insp-row${changed ? ' mlide-trace-changed' : ''}`, role: 'treeitem' });
    const name = h('span', { class: 'mlide-insp-name' }, label);
    if (v.k === 'p') {
      row.append(h('span', { class: 'mlide-insp-twisty' }), name, h('span', { class: 'mlide-insp-eq' }, ' = '), h('span', { class: `mlide-val mlide-val-${cssType(v.t)}`, title: v.t }, v.v));
      return row;
    }
    const o = heap[v.id];
    const cycle = seen.has(v.id);
    const summary = h('span', { class: 'mlide-insp-summary' }, o ? describe(o) : 'not recorded', cycle ? ' (shown above)' : '');
    if (!o || cycle || !hasChildren(o)) {
      row.append(h('span', { class: 'mlide-insp-twisty' }), name, h('span', { class: 'mlide-insp-eq' }, ' = '), summary);
      return row;
    }
    const kids = h('div', { class: 'mlide-insp-kids', role: 'group' });
    const twisty = h('button', { class: 'mlide-insp-twisty', 'aria-label': `Open ${label}` }, '▸');
    const set = (on: boolean) => {
      twisty.textContent = on ? '▾' : '▸';
      twisty.setAttribute('aria-expanded', String(on));
      row.setAttribute('aria-expanded', String(on));
      if (on) {
        this.open.add(path);
        const inner = new Set(seen).add(v.id);
        kids.replaceChildren(...children(o).map(([k, cv], i) => this.node(k, cv, `${path}/${i}`, false, level + 1, inner)), ...(o.more ? [h('div', { class: 'mlide-heap-more' }, `… ${o.more} more not recorded`)] : []));
        kids.hidden = false;
      } else {
        this.open.delete(path);
        kids.replaceChildren();
        kids.hidden = true;
      }
    };
    twisty.addEventListener('click', () => set(!this.open.has(path)));
    name.addEventListener('dblclick', () => set(!this.open.has(path)));
    row.append(twisty, name, h('span', { class: 'mlide-insp-eq' }, ' = '), summary);
    const wrap = h('div', {}, row, kids);
    set(this.open.has(path));
    return wrap;
  }
}

function hasChildren(o: HeapObject): boolean {
  return !!(o.items?.length || o.entries?.length || o.attrs?.length);
}

function children(o: HeapObject): [string, Value][] {
  if (o.items) return o.items.map((v, i) => [`[${i}]`, v]);
  if (o.entries) return o.entries.map(([k, v]) => [k.k === 'p' ? k.v : '(key)', v]);
  return o.attrs ?? [];
}

function describe(o: HeapObject): string {
  const n = (o.items?.length ?? o.entries?.length ?? 0) + (o.more ?? 0);
  if (o.items || o.entries) return `${o.t} (${n} item${n === 1 ? '' : 's'})`;
  return o.t;
}

function cssType(t: string): string {
  if (/^(int|float|number|bigint|long|double|complex|short|byte|unsigned|size_t|decimal)$/.test(t)) return 'num';
  if (/^(str|string|char|String)$/.test(t)) return 'str';
  if (/^(bool|boolean)$/.test(t)) return 'bool';
  if (/^(NoneType|null|undefined)$/.test(t)) return 'none';
  return 'other';
}
