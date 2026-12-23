/**
 * The floating "Post-Run Trace Mode" toolbar: shown while a recorded run is being replayed, over
 * the editor's top right corner at first, dragged anywhere inside the IDE by its title. Its buttons move
 * through the run as a debugger would (trace/debug.ts); Exit and ✕ end trace mode.
 */
import { h } from '../dom';
import type { Move } from './debug';

export interface ToolbarPosition {
  /** Distance from the IDE's top-left corner, in pixels. */
  x: number;
  y: number;
}

interface ButtonSpec {
  move: Move;
  /** SVG path data on a 16x16 grid: `F` paths are filled, the rest stroked. */
  icon: string[];
  label: string;
  keys: string;
  /** Starts a group: a little space before it. */
  group?: boolean;
  cls?: string;
}

const DOT = 'F M8 11.6a1.5 1.5 0 1 1 0 3a1.5 1.5 0 1 1 0-3z';

/**
 * Stepping first (backwards, then forwards), then the ends of the run, then Continue. "Back to
 * the previous breakpoint" (Alt+F8) and "Step back out" (Alt+Shift+F11) are keys only.
 */
const BUTTONS: ButtonSpec[] = [
  { move: 'back-over', icon: ['M12.5 9.5a4.5 4.5 0 0 0-9 0', 'M1.6 7.4l1.9 2.1 2.2-1.8', DOT], label: 'Step back over', keys: 'Alt+F10' },
  { move: 'back-into', icon: ['F M11.5 3v10L4.5 8z'], label: 'Step back', keys: 'Alt+F11 or ←' },
  { move: 'into', icon: ['F M4.5 3v10l7-5z'], label: 'Step into', keys: 'F11 or →' },
  { move: 'over', icon: ['M3.5 9.5a4.5 4.5 0 0 1 9 0', 'M10.3 7.7l2.2 1.8 1.9-2.1', DOT], label: 'Step over', keys: 'F10' },
  { move: 'out', icon: ['M8 10V2.5', 'M4.8 5.7 8 2.5l3.2 3.2', DOT], label: 'Step out', keys: 'Shift+F11' },
  { move: 'start', icon: ['M3.5 3v10', 'F M13 3v10L5.5 8z'], label: 'First step', keys: 'Home', group: true },
  { move: 'end', icon: ['F M3 3v10l7.5-5z', 'M12.5 3v10'], label: 'Last step', keys: 'End' },
  { move: 'continue', icon: ['F M1.5 3v10l6.5-5z', 'F M8 3v10l6.5-5z'], label: 'Continue', keys: 'F8: to the next breakpoint, or to the end', group: true, cls: 'mlide-ttb-continue' },
];

const SVG = 'http://www.w3.org/2000/svg';

function icon(paths: string[]): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'mlide-ttb-icon');
  for (const p of paths) {
    const filled = p.startsWith('F ');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', filled ? p.slice(2) : p);
    if (filled) path.setAttribute('fill', 'currentColor');
    else {
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '1.7');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
    }
    svg.append(path);
  }
  return svg;
}

export class TraceToolbar {
  readonly el: HTMLElement;
  private label: HTMLElement;
  private note: HTMLElement;
  private buttons = new Map<Move, HTMLButtonElement>();
  private pos: ToolbarPosition | null = null;
  onMove: (how: Move) => void = () => {};
  onExit: () => void = () => {};
  /** The toolbar was dragged somewhere new (to remember). */
  onPlaced: (pos: ToolbarPosition) => void = () => {};

  constructor(private readonly container: HTMLElement) {
    const title = h('div', { class: 'mlide-ttb-title', title: 'Drag to move' }, h('span', { class: 'mlide-ttb-grip', 'aria-hidden': 'true' }, '⠿'), 'Post-Run Trace Mode');
    const close = h('button', { class: 'mlide-ttb-close', title: 'End trace mode (Esc)', 'aria-label': 'End trace mode', onclick: () => this.onExit() }, '✕');
    const row = h('div', { class: 'mlide-ttb-row' });
    for (const b of BUTTONS) {
      const cls = `mlide-btn mlide-btn-small mlide-ttb-btn${b.group ? ' mlide-ttb-group' : ''}${b.cls ? ` ${b.cls}` : ''}`;
      const btn = h('button', { class: cls, title: `${b.label} (${b.keys})`, 'aria-label': b.label, onclick: () => this.onMove(b.move) });
      btn.append(icon(b.icon));
      this.buttons.set(b.move, btn);
      row.append(btn);
    }
    row.append(h('button', { class: 'mlide-btn mlide-btn-small mlide-ttb-exit', title: 'Back to editing (Esc)', 'aria-label': 'Exit', onclick: () => this.onExit() }, 'Exit'));
    this.label = h('div', { class: 'mlide-ttb-label', 'aria-live': 'polite' });
    this.note = h('div', { class: 'mlide-ttb-note' });
    this.el = h('div', { class: 'mlide-ttb', role: 'toolbar', 'aria-label': 'Post-Run Trace Mode', hidden: true }, h('div', { class: 'mlide-ttb-head' }, title, close), row, this.label, this.note);
    this.drag(title);
    window.addEventListener('resize', this.keepInside);
  }

  show(): void {
    this.el.hidden = false;
    this.place();
  }

  hide(): void {
    this.el.hidden = true;
  }

  get visible(): boolean {
    return !this.el.hidden;
  }

  /** Where it goes (null: under the top row, at the right). */
  setPosition(pos: ToolbarPosition | null): void {
    this.pos = pos;
    if (this.visible) this.place();
  }

  /** The step counter, and which moves can go anywhere. */
  update(label: string, can: (how: Move) => boolean, note = '', warn = false): void {
    this.label.textContent = label;
    this.note.textContent = note;
    this.note.hidden = !note;
    this.note.classList.toggle('mlide-ttb-warn', warn);
    for (const [how, btn] of this.buttons) btn.disabled = !can(how);
  }

  private place() {
    const box = this.container.getBoundingClientRect();
    const w = this.el.offsetWidth || 420;
    const x = this.pos ? this.pos.x : Math.max(8, box.width - w - 12);
    // Not over the top row: it would cover the status and its "(see errors)" link.
    const row = this.container.querySelector('.mlide-toolbar')?.getBoundingClientRect();
    const y = this.pos ? this.pos.y : row ? row.bottom - box.top + 6 : 4;
    this.moveTo(x, y);
  }

  private moveTo(x: number, y: number) {
    const box = this.container.getBoundingClientRect();
    const maxX = Math.max(0, box.width - this.el.offsetWidth);
    const maxY = Math.max(0, box.height - this.el.offsetHeight);
    this.el.style.left = `${Math.round(Math.max(0, Math.min(x, maxX)))}px`;
    this.el.style.top = `${Math.round(Math.max(0, Math.min(y, maxY)))}px`;
  }

  private keepInside = () => {
    if (this.visible) this.place();
  };

  private drag(handle: HTMLElement) {
    let dx = 0;
    let dy = 0;
    const move = (e: PointerEvent) => {
      const box = this.container.getBoundingClientRect();
      this.moveTo(e.clientX - box.left - dx, e.clientY - box.top - dy);
    };
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const r = this.el.getBoundingClientRect();
      dx = e.clientX - r.left;
      dy = e.clientY - r.top;
      handle.setPointerCapture(e.pointerId);
      handle.addEventListener('pointermove', move);
      handle.addEventListener(
        'pointerup',
        () => {
          handle.removeEventListener('pointermove', move);
          this.pos = { x: parseFloat(this.el.style.left) || 0, y: parseFloat(this.el.style.top) || 0 };
          this.onPlaced(this.pos);
        },
        { once: true },
      );
      e.preventDefault();
    });
  }

  destroy(): void {
    window.removeEventListener('resize', this.keepInside);
  }
}
