/**
 * Replaying a recorded trace: a slider and step buttons move through the run; each step shows
 * every frame's variables (changed ones highlighted), the objects they refer to with arrows to
 * them, Python Tutor style, and — through `onStep` — the editor's line and the output so far.
 */
import { h } from '../dom';
import type { HeapObject, TraceData, TraceStep, Value } from './format';

const SVG = 'http://www.w3.org/2000/svg';

export class TraceView {
  readonly el: HTMLElement;
  private slider: HTMLInputElement;
  private label: HTMLElement;
  private note: HTMLElement;
  private body: HTMLElement;
  private stack: HTMLElement;
  private heap: HTMLElement;
  private arrows: SVGSVGElement;
  private data: TraceData = { steps: [], truncated: false };
  private index = 0;
  private resize = new ResizeObserver(() => this.drawArrows());
  onStep: (step: TraceStep | null) => void = () => {};

  constructor() {
    this.slider = h('input', { type: 'range', min: '0', max: '0', value: '0', class: 'mlide-trace-slider', 'aria-label': 'Trace step' });
    this.slider.addEventListener('input', () => this.go(Number(this.slider.value)));
    const btn = (label: string, title: string, fn: () => void) => h('button', { class: 'mlide-btn mlide-btn-small', title, 'aria-label': title, onclick: fn }, label);
    this.label = h('span', { class: 'mlide-trace-label' });
    this.note = h('div', { class: 'mlide-trace-note' });
    this.stack = h('div', { class: 'mlide-trace-stack' });
    this.heap = h('div', { class: 'mlide-trace-heap' });
    this.arrows = document.createElementNS(SVG, 'svg');
    this.arrows.setAttribute('class', 'mlide-trace-arrows');
    this.arrows.setAttribute('aria-hidden', 'true');
    this.body = h('div', { class: 'mlide-trace-body' }, h('div', { class: 'mlide-trace-col' }, h('div', { class: 'mlide-trace-col-title' }, 'Frames'), this.stack), h('div', { class: 'mlide-trace-col' }, h('div', { class: 'mlide-trace-col-title' }, 'Objects'), this.heap));
    this.body.append(this.arrows);
    this.body.addEventListener('scroll', () => this.drawArrows(), { passive: true });
    this.el = h(
      'section',
      { class: 'mlide-trace', 'aria-label': 'Variable trace' },
      h('div', { class: 'mlide-trace-controls' },
        btn('⏮', 'First step', () => this.go(0)),
        btn('◀', 'Previous step (←)', () => this.go(this.index - 1)),
        this.slider,
        btn('▶', 'Next step (→)', () => this.go(this.index + 1)),
        btn('⏭', 'Last step', () => this.go(this.data.steps.length - 1)),
        this.label,
      ),
      this.note,
      this.body,
    );
    this.el.addEventListener('keydown', (e) => {
      if (e.target === this.slider) return;
      if (e.key === 'ArrowLeft') this.go(this.index - 1), e.preventDefault();
      if (e.key === 'ArrowRight') this.go(this.index + 1), e.preventDefault();
    });
    this.resize.observe(this.body);
  }

  get hasSteps(): boolean {
    return this.data.steps.length > 0;
  }

  set(data: TraceData): void {
    this.data = data;
    this.slider.max = String(Math.max(0, data.steps.length - 1));
    this.go(0);
  }

  clear(): void {
    this.data = { steps: [], truncated: false };
    this.stack.replaceChildren();
    this.heap.replaceChildren();
    this.arrows.replaceChildren();
    this.label.textContent = '';
    this.note.textContent = '';
  }

  /** Show the current step again (when the panel becomes visible). */
  refresh(): void {
    if (this.hasSteps) this.go(this.index);
  }

  go(i: number): void {
    const steps = this.data.steps;
    if (!steps.length) {
      this.label.textContent = 'No steps were recorded.';
      this.onStep(null);
      return;
    }
    this.index = Math.max(0, Math.min(steps.length - 1, i));
    this.slider.value = String(this.index);
    const step = steps[this.index]!;
    const prev = this.index > 0 ? steps[this.index - 1] : undefined;
    this.label.textContent = `Step ${this.index + 1} of ${steps.length}${this.data.truncated && this.index === steps.length - 1 ? ' (recording stopped here)' : ''} · line ${step.line}`;
    const what = step.event === 'call' ? `Calling ${step.frames[step.frames.length - 1]?.func ?? ''}` : step.event === 'return' ? `Returning from ${step.frames[step.frames.length - 1]?.func ?? ''}${step.note ? `: ${step.note}` : ''}` : step.event === 'exception' ? `Exception: ${step.note ?? ''}` : `Line ${step.line} runs next`;
    this.note.textContent = what;
    this.note.className = `mlide-trace-note mlide-trace-note-${step.event}`;
    this.render(step, prev);
    this.onStep(step);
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
    const reachable = reachableIds(step);
    this.heap.replaceChildren(
      ...reachable.map((id) => {
        const obj = step.heap[id]!;
        return h('div', { class: 'mlide-heap-obj', 'data-id': String(id) }, h('div', { class: 'mlide-heap-type' }, obj.t), this.objectBody(obj));
      }),
    );
    if (!reachable.length) this.heap.append(h('div', { class: 'mlide-frame-empty' }, 'none'));
    requestAnimationFrame(() => this.drawArrows());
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
      const toLeft = b.left + sx >= x1;
      const x2 = toLeft ? b.left + sx : b.right + sx;
      const y2 = b.top + 12 + sy;
      const dx = Math.max(30, Math.abs(x2 - x1) / 2);
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('d', `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${toLeft ? x2 - dx : x2 + dx} ${y2}, ${x2} ${y2}`);
      path.setAttribute('class', 'mlide-arrow');
      path.setAttribute('marker-end', 'url(#mlide-arrowhead)');
      svg.append(path);
    }
  }

  destroy(): void {
    this.resize.disconnect();
  }
}

function cssType(t: string): string {
  if (/^(int|float|number|bigint|long|double|complex)$/.test(t)) return 'num';
  if (/^(str|string|char)$/.test(t)) return 'str';
  if (/^(bool|boolean)$/.test(t)) return 'bool';
  if (/^(NoneType|null|undefined)$/.test(t)) return 'none';
  return 'other';
}

/** Objects reachable from the frames, in the order first met (so the layout follows the code). */
function reachableIds(step: TraceStep): number[] {
  const seen = new Set<number>();
  const order: number[] = [];
  const visit = (v: Value) => {
    if (v.k !== 'r' || seen.has(v.id)) return;
    seen.add(v.id);
    order.push(v.id);
    const o = step.heap[v.id];
    if (!o) return;
    o.items?.forEach(visit);
    o.entries?.forEach(([a, b]) => (visit(a), visit(b)));
    o.attrs?.forEach(([, b]) => visit(b));
  };
  step.frames.forEach((f) => f.vars.forEach(([, v]) => visit(v)));
  return order;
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
