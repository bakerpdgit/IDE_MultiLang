/**
 * The floating "Post-Run Trace Mode" toolbar: shown while a recorded run is being replayed, over
 * the IDE's top row at first, dragged anywhere inside the IDE by its title. Its buttons move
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
  icon: string;
  label: string;
  keys: string;
}

const BUTTONS: ButtonSpec[] = [
  { move: 'start', icon: '⏮', label: 'First step', keys: 'Home' },
  { move: 'back-continue', icon: '⏪', label: 'Back to the previous breakpoint', keys: 'Alt+F8' },
  { move: 'back-out', icon: '⤒', label: 'Step back out (to the call)', keys: 'Alt+Shift+F11' },
  { move: 'back-over', icon: '↶', label: 'Step back over', keys: 'Alt+F10' },
  { move: 'back-into', icon: '◀', label: 'Step back', keys: 'Alt+F11 or ←' },
  { move: 'into', icon: '▶', label: 'Step into', keys: 'F11 or →' },
  { move: 'over', icon: '↷', label: 'Step over', keys: 'F10' },
  { move: 'out', icon: '⤓', label: 'Step out', keys: 'Shift+F11' },
  { move: 'continue', icon: '⏩', label: 'Continue to the next breakpoint', keys: 'F8' },
  { move: 'end', icon: '⏭', label: 'Last step', keys: 'End' },
];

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
      const btn = h('button', { class: 'mlide-btn mlide-btn-small mlide-ttb-btn', title: `${b.label} (${b.keys})`, 'aria-label': b.label, onclick: () => this.onMove(b.move) }, b.icon);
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

  /** Where it goes (null: over the top row, at the right). */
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
    const y = this.pos ? this.pos.y : 4;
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
