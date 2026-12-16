/**
 * Replaying a recorded trace. A slider moves through the run (the floating toolbar, trace/toolbar.ts,
 * moves as a debugger does); each step shows either
 *  - the Diagram: every frame's variables (changed ones highlighted) and the objects they refer to,
 *    with arrows to them, Python Tutor style. Objects are laid out to cut crossings (layout.ts) and
 *    can be dragged by their title (or moved with the arrow keys once focused); a moved box stays
 *    where it was put at every step, until Tidy (or a double-click on it) lets it go;
 *  - the Variables: a debugger's call stack, locals and globals, opening into objects (inspector.ts).
 * Through `onStep` the editor shows the step's line and the output pane the output so far.
 */
import { h } from '../dom';
import type { TraceStore } from './deltas';
import type { HeapObject, TraceStep, Value } from './format';
import { Inspector } from './inspector';
import { columns, place } from './layout';

const SVG = 'http://www.w3.org/2000/svg';
const KEY_NUDGE = 8;

export class TraceView {
  readonly el: HTMLElement;
  private slider: HTMLInputElement;
  private note: HTMLElement;
  private body: HTMLElement;
  private stack: HTMLElement;
  private heap: HTMLElement;
  private arrows: SVGSVGElement;
  private inspector = new Inspector();
  private diagramTab: HTMLButtonElement;
  private varsTab: HTMLButtonElement;
  private tidyBtn: HTMLButtonElement;
  private store: TraceStore | null = null;
  private i = 0;
  private current: TraceStep | null = null;
  private mode: 'diagram' | 'vars' = 'diagram';
  /** Boxes the viewer has moved, by object id: they stay put for the rest of the run. */
  private pins = new Map<number, { x: number; y: number }>();
  private arrowFrame = 0;
  private resize = new ResizeObserver(() => this.queueArrows());
  onStep: (step: TraceStep | null, index: number) => void = () => {};
  /** A caller's frame was chosen in Variables: show its line (null: the step's own). */
  onFrameLine: (line: number | null) => void = () => {};

  constructor() {
    this.slider = h('input', { type: 'range', min: '0', max: '0', value: '0', class: 'mlide-trace-slider', 'aria-label': 'Trace step' });
    this.slider.addEventListener('input', () => this.go(Number(this.slider.value)));
    const tab = (label: string, mode: 'diagram' | 'vars') =>
      h('button', { class: `mlide-subtab${mode === this.mode ? ' mlide-subtab-on' : ''}`, role: 'tab', 'aria-selected': String(mode === this.mode), onclick: () => this.setMode(mode) }, label);
    this.diagramTab = tab('Diagram', 'diagram');
    this.varsTab = tab('Variables', 'vars');
    this.tidyBtn = h('button', { class: 'mlide-btn mlide-btn-small', title: 'Put every moved box back where the layout puts it', onclick: () => this.tidy() }, 'Tidy');
    this.note = h('div', { class: 'mlide-trace-note' });
    this.stack = h('div', { class: 'mlide-trace-stack' });
    this.heap = h('div', { class: 'mlide-trace-heap' });
    this.arrows = document.createElementNS(SVG, 'svg');
    this.arrows.setAttribute('class', 'mlide-trace-arrows');
    this.arrows.setAttribute('aria-hidden', 'true');
    this.body = h('div', { class: 'mlide-trace-body' }, h('div', { class: 'mlide-trace-col' }, h('div', { class: 'mlide-trace-col-title' }, 'Frames'), this.stack), h('div', { class: 'mlide-trace-col mlide-trace-col-heap' }, h('div', { class: 'mlide-trace-col-title' }, 'Objects'), this.heap));
    this.body.append(this.arrows);
    this.body.addEventListener('scroll', () => this.queueArrows(), { passive: true });
    this.inspector.el.hidden = true;
    this.inspector.onFrameLine = (line) => this.onFrameLine(line);
    this.el = h(
      'section',
      { class: 'mlide-trace', 'aria-label': 'Variable trace' },
      h('div', { class: 'mlide-trace-controls' },
        h('div', { class: 'mlide-subtabs', role: 'tablist' }, this.diagramTab, this.varsTab),
        this.slider,
        this.tidyBtn,
      ),
      this.note,
      this.body,
      this.inspector.el,
    );
    this.el.addEventListener('keydown', (e) => {
      if (e.target === this.slider || (e.target as HTMLElement).closest?.('.mlide-heap-type')) return;
      if (e.key === 'ArrowLeft') this.go(this.i - 1), e.preventDefault();
      if (e.key === 'ArrowRight') this.go(this.i + 1), e.preventDefault();
    });
    this.resize.observe(this.body);
  }

  get hasSteps(): boolean {
    return !!this.store && this.store.length > 0;
  }

  get index(): number {
    return this.i;
  }

  get steps(): TraceStore | null {
    return this.store;
  }

  /** A new run's trace: everything moved is let go. */
  set(store: TraceStore, start = 0): void {
    this.store = store;
    this.pins.clear();
    this.inspector.clear();
    this.slider.max = String(Math.max(0, store.length - 1));
    this.go(start);
  }

  clear(): void {
    this.store = null;
    this.current = null;
    this.pins.clear();
    this.inspector.clear();
    this.stack.replaceChildren();
    this.heap.replaceChildren();
    this.arrows.replaceChildren();
    this.note.textContent = '';
  }

  /** Show the current step again (when the panel becomes visible). */
  refresh(): void {
    if (this.hasSteps) this.go(this.i);
  }

  /** "Step 12 of 340", with the step counted through the whole run when recording began late. */
  label(): string {
    const s = this.store;
    if (!s || !s.length) return 'No steps were recorded';
    const ran = s.skipped ? ` · step ${(s.skipped + this.i + 1).toLocaleString()} of the run` : '';
    return `Step ${(this.i + 1).toLocaleString()} of ${s.length.toLocaleString()}${ran} · line ${this.current?.line ?? '?'}`;
  }

  go(i: number): void {
    const s = this.store;
    if (!s || !s.length) {
      this.onStep(null, 0);
      return;
    }
    this.i = Math.max(0, Math.min(s.length - 1, i));
    this.slider.value = String(this.i);
    const step = s.step(this.i);
    const prev = this.i > 0 ? s.step(this.i - 1) : undefined;
    // step(i - 1) moved the store's cache back; ask for i again so the next step forward is cheap.
    if (prev) s.step(this.i);
    this.current = step;
    const top = step.frames[step.frames.length - 1]?.func ?? '';
    const what = step.event === 'call' ? `Calling ${top}` : step.event === 'return' ? `Returning from ${top}${step.note ? `: ${step.note}` : ''}` : step.event === 'exception' ? `Exception: ${step.note ?? ''}` : `Line ${step.line} runs next`;
    this.note.textContent = what;
    this.note.className = `mlide-trace-note mlide-trace-note-${step.event}`;
    if (this.mode === 'diagram') this.render(step, prev);
    else this.inspector.show(step, prev, this.callerLines(step));
    this.onStep(step, this.i);
  }

  private setMode(mode: 'diagram' | 'vars') {
    this.mode = mode;
    this.diagramTab.setAttribute('aria-selected', String(mode === 'diagram'));
    this.varsTab.setAttribute('aria-selected', String(mode === 'vars'));
    this.diagramTab.classList.toggle('mlide-subtab-on', mode === 'diagram');
    this.varsTab.classList.toggle('mlide-subtab-on', mode === 'vars');
    this.body.hidden = mode !== 'diagram';
    this.tidyBtn.hidden = mode !== 'diagram';
    this.inspector.el.hidden = mode !== 'vars';
    this.refresh();
  }

  /** For each frame, the line it is on: a caller's is the last line it ran before its call. */
  private callerLines(step: TraceStep): (number | undefined)[] {
    const s = this.store!;
    const out: (number | undefined)[] = [];
    for (let fi = 0; fi < step.frames.length - 1; fi++) {
      const want = fi + 1;
      for (let j = this.i - 1; j >= 0 && j >= this.i - 50_000; j--) {
        const r = s.raw(j);
        if (r.frames.length === want && r.frames[fi]?.func === step.frames[fi]?.func) {
          out[fi] = r.line;
          break;
        }
        if (r.frames.length < want) break;
      }
    }
    return out;
  }

  private render(step: TraceStep, prev?: TraceStep) {
    const before = new Map<string, string>();
    if (prev) prev.frames.forEach((f, fi) => f.vars.forEach(([n, v]) => before.set(`${fi}:${f.func}:${n}`, sig(v, prev.heap))));
    this.stack.replaceChildren(
      ...step.frames.map((f, fi) => {
        const top = fi === step.frames.length - 1;
        const rows = f.vars.map(([name, v]) => {
          const key = `${fi}:${f.func}:${name}`;
          const changed = prev !== undefined && before.get(key) !== sig(v, step.heap);
          return h('tr', { class: changed ? 'mlide-trace-changed' : '' }, h('th', { scope: 'row' }, name), h('td', {}, this.value(v)));
        });
        return h('div', { class: `mlide-frame${top ? ' mlide-frame-top' : ''}` },
          h('div', { class: 'mlide-frame-name' }, f.func),
          rows.length ? h('table', {}, h('tbody', {}, ...rows)) : h('div', { class: 'mlide-frame-empty' }, 'no variables yet'),
        );
      }),
    );
    const { cols } = columns(step);
    const boxes = new Map<number, HTMLElement>();
    for (const c of cols) {
      for (const id of c) {
        const obj = step.heap[id]!;
        const title = h('div', { class: 'mlide-heap-type', tabindex: '0', title: 'Drag to move (or focus and use the arrow keys); double-click to put it back', 'aria-label': `${obj.t}: drag or use the arrow keys to move` }, obj.t);
        const box = h('div', { class: `mlide-heap-obj${this.pins.has(id) ? ' mlide-heap-pinned' : ''}`, 'data-id': String(id) }, title, this.objectBody(obj));
        this.drag(title, box, id);
        boxes.set(id, box);
      }
    }
    this.heap.replaceChildren(...boxes.values());
    if (!boxes.size) {
      this.heap.append(h('div', { class: 'mlide-frame-empty' }, 'none'));
      this.heap.style.width = this.heap.style.height = '';
    } else this.layout(cols, boxes);
    this.queueArrows();
  }

  private layout(cols: number[][], boxes: Map<number, HTMLElement>) {
    // Measure every box at its natural size (they are laid out in a row until placed).
    const sizes = new Map<number, { w: number; h: number }>();
    for (const [id, el] of boxes) sizes.set(id, { w: el.offsetWidth || 80, h: el.offsetHeight || 40 });
    const at = place(cols, (id) => sizes.get(id)!, this.pins);
    let w = 0;
    let hgt = 0;
    for (const [id, b] of at) {
      const el = boxes.get(id)!;
      el.style.left = `${b.x}px`;
      el.style.top = `${b.y}px`;
      w = Math.max(w, b.x + b.w);
      hgt = Math.max(hgt, b.y + b.h);
    }
    this.heap.classList.add('mlide-trace-heap-placed');
    this.heap.style.width = `${w + 8}px`;
    this.heap.style.height = `${hgt + 8}px`;
  }

  private drag(handle: HTMLElement, box: HTMLElement, id: number) {
    let dx = 0;
    let dy = 0;
    const moveTo = (x: number, y: number) => {
      x = Math.max(0, Math.round(x));
      y = Math.max(0, Math.round(y));
      box.style.left = `${x}px`;
      box.style.top = `${y}px`;
      this.pins.set(id, { x, y });
      box.classList.add('mlide-heap-pinned');
      this.grow(box);
      this.queueArrows();
    };
    const move = (e: PointerEvent) => {
      const r = this.heap.getBoundingClientRect();
      moveTo(e.clientX - r.left - dx, e.clientY - r.top - dy);
    };
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const r = box.getBoundingClientRect();
      dx = e.clientX - r.left;
      dy = e.clientY - r.top;
      handle.setPointerCapture(e.pointerId);
      box.classList.add('mlide-heap-dragging');
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', () => {
        handle.removeEventListener('pointermove', move);
        box.classList.remove('mlide-heap-dragging');
      }, { once: true });
      e.preventDefault();
    });
    handle.addEventListener('keydown', (e) => {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!d) return;
      e.preventDefault();
      e.stopPropagation();
      moveTo(box.offsetLeft + d[0]! * KEY_NUDGE, box.offsetTop + d[1]! * KEY_NUDGE);
    });
    handle.addEventListener('dblclick', () => {
      if (!this.pins.delete(id)) return;
      this.refresh();
    });
  }

  /** Let the objects' area grow to hold a box moved past its edge. */
  private grow(box: HTMLElement) {
    const w = box.offsetLeft + box.offsetWidth + 8;
    const hgt = box.offsetTop + box.offsetHeight + 8;
    if (w > this.heap.offsetWidth) this.heap.style.width = `${w}px`;
    if (hgt > this.heap.offsetHeight) this.heap.style.height = `${hgt}px`;
  }

  private tidy() {
    this.pins.clear();
    this.refresh();
  }

  private value(v: Value): HTMLElement {
    if (v.k === 'p') return h('span', { class: `mlide-val mlide-val-${cssType(v.t)}`, title: v.t }, v.v);
    return h('span', { class: 'mlide-ref', 'data-ref': String(v.id), title: 'Points to an object' }, '●');
  }

  private objectBody(o: HeapObject): HTMLElement {
    const more = o.more ? h('span', { class: 'mlide-heap-more' }, `… ${o.more} more`) : null;
    if (o.items) {
      return h('div', { class: 'mlide-heap-items' },
        ...o.items.map((v, i) => h('div', { class: 'mlide-heap-cell' }, h('div', { class: 'mlide-heap-index' }, String(i)), h('div', { class: 'mlide-heap-cellval' }, this.value(v)))),
        more,
      );
    }
    const pairs: [HTMLElement, Value][] = o.entries
      ? o.entries.map(([k, v]) => [this.value(k), v])
      : (o.attrs ?? []).map(([k, v]) => [h('span', { class: 'mlide-heap-key' }, k), v]);
    return h('table', { class: 'mlide-heap-table' }, h('tbody', {}, ...pairs.map(([k, v]) => h('tr', {}, h('th', {}, k), h('td', {}, this.value(v))))), more ? h('caption', {}, more) : null);
  }

  private queueArrows() {
    if (this.arrowFrame) return;
    this.arrowFrame = requestAnimationFrame(() => {
      this.arrowFrame = 0;
      this.drawArrows();
    });
  }

  private drawArrows() {
    const svg = this.arrows;
    svg.replaceChildren();
    if (!this.body.isConnected || this.body.offsetParent === null) return;
    const box = this.body.getBoundingClientRect();
    svg.setAttribute('width', String(this.body.scrollWidth));
    svg.setAttribute('height', String(this.body.scrollHeight));
    const defs = document.createElementNS(SVG, 'defs');
    const marker = document.createElementNS(SVG, 'marker');
    marker.setAttribute('id', 'mlide-arrowhead');
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '9');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '7');
    marker.setAttribute('markerHeight', '7');
    marker.setAttribute('orient', 'auto-start-reverse');
    const tip = document.createElementNS(SVG, 'path');
    tip.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
    tip.setAttribute('class', 'mlide-arrow-tip');
    marker.append(tip);
    defs.append(marker);
    svg.append(defs);
    const sx = this.body.scrollLeft - box.left;
    const sy = this.body.scrollTop - box.top;
    for (const ref of this.body.querySelectorAll<HTMLElement>('.mlide-ref')) {
      const target = this.heap.querySelector<HTMLElement>(`.mlide-heap-obj[data-id="${ref.dataset.ref}"]`);
      if (!target) continue;
      const a = ref.getBoundingClientRect();
      const b = target.getBoundingClientRect();
      const x1 = a.left + a.width / 2 + sx;
      const y1 = a.top + a.height / 2 + sy;
      // Into the nearer side of the box, level with its title.
      const toLeft = Math.abs(b.left + sx - x1) <= Math.abs(b.right + sx - x1);
      const x2 = toLeft ? b.left + sx : b.right + sx;
      const y2 = b.top + 12 + sy;
      const out = toLeft === b.left + sx >= x1 ? 1 : -1;
      const dx = Math.max(30, Math.abs(x2 - x1) / 2);
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('d', `M ${x1} ${y1} C ${x1 + out * dx} ${y1}, ${toLeft ? x2 - dx : x2 + dx} ${y2}, ${x2} ${y2}`);
      path.setAttribute('class', 'mlide-arrow');
      path.setAttribute('marker-end', 'url(#mlide-arrowhead)');
      svg.append(path);
    }
  }

  destroy(): void {
    this.resize.disconnect();
    cancelAnimationFrame(this.arrowFrame);
  }
}

function cssType(t: string): string {
  if (/^(int|float|number|bigint|long|double|complex)$/.test(t)) return 'num';
  if (/^(str|string|char)$/.test(t)) return 'str';
  if (/^(bool|boolean)$/.test(t)) return 'bool';
  if (/^(NoneType|null|undefined)$/.test(t)) return 'none';
  return 'other';
}

/** A value's contents as text, following references a few levels, to tell whether it changed. */
export function sig(v: Value, heap: Record<number, HeapObject>, depth = 4): string {
  if (v.k === 'p') return `${v.t}:${v.v}`;
  const o = heap[v.id];
  if (!o || depth <= 0) return `#${v.id}`;
  const parts: string[] = [o.t];
  o.items?.forEach((x) => parts.push(sig(x, heap, depth - 1)));
  o.entries?.forEach(([a, b]) => parts.push(`${sig(a, heap, depth - 1)}=${sig(b, heap, depth - 1)}`));
  o.attrs?.forEach(([a, b]) => parts.push(`${a}=${sig(b, heap, depth - 1)}`));
  if (o.more) parts.push(`+${o.more}`);
  return `{${parts.join(',')}}`;
}
