/**
 * The Window pane: where a Python program's tkinter windows (and so turtle's) are drawn, beside
 * the editor. Hidden until a run draws something; emptied when the next run starts. A finished
 * program's window stays on screen, inert, until then.
 *
 * The drawing arrives from the worker as `tk` batches (applied to a TkRenderer), and what the
 * student does in the window goes back as `tk-events`, which the worker hands to Python between
 * turns of the window's event loop (src/workers/python/tk/setup.ts).
 */
import { h } from '../dom';
import { TkRenderer } from './renderer';
import './tk.css';

const ZOOMS: [string, string][] = [
  ['fit', 'Fit'],
  ['0.5', '50%'],
  ['0.75', '75%'],
  ['1', '100%'],
  ['1.25', '125%'],
  ['1.5', '150%'],
];

export class TkPane {
  readonly el: HTMLElement;
  /** Called when the pane is shown or hidden, so the layout around it can adjust. */
  onVisible: (shown: boolean) => void = () => {};
  /** Clicks and keys for the running program (a JSON array). */
  onEvents: (events: string) => void = () => {};
  private body: HTMLElement;
  private host: HTMLElement;
  private zoom: HTMLSelectElement;
  private renderer: TkRenderer | null = null;
  private sendTimer = 0;

  constructor() {
    this.zoom = h('select', { class: 'mlide-select mlide-select-small', 'aria-label': 'Window zoom', title: 'Zoom' }, ...ZOOMS.map(([v, label]) => h('option', { value: v }, label)));
    this.zoom.addEventListener('change', () => this.applyZoom());
    this.host = h('div', { class: 'mlide-tk-host' });
    this.body = h('div', { class: 'mlide-tk-body' }, this.host);
    this.el = h(
      'section',
      { class: 'mlide-pane mlide-tk', 'aria-label': 'Window', hidden: true },
      h('header', { class: 'mlide-pane-head' },
        h('span', { class: 'mlide-pane-title' }, 'Window'),
        h('span', { class: 'mlide-spacer' }),
        this.zoom,
        h('button', { class: 'mlide-btn mlide-btn-small', title: 'Hide the window pane', 'aria-label': 'Hide the window pane', onclick: () => this.show(false) }, '✕'),
      ),
      this.body,
    );
  }

  get shown(): boolean {
    return !this.el.hidden;
  }

  /** A run is starting: last run's window goes. */
  reset(): void {
    clearTimeout(this.sendTimer);
    this.renderer?.dispose();
    this.renderer = null;
    this.host.replaceChildren();
    this.show(false);
  }

  /** A batch of drawing from the running program. */
  ops(ops: string): void {
    if (!this.renderer) {
      this.renderer = new TkRenderer(this.host, { onEvent: () => this.queueSend() });
      this.show(true);
      this.applyZoom();
    }
    this.renderer.flush(ops);
  }

  /** The run is over: the window stays, but nothing in it works any more. */
  end(): void {
    clearTimeout(this.sendTimer);
    this.renderer?.end();
    // Closed by the student (or the program): nothing is left to look at.
    if (this.renderer && !this.renderer.hasWindows()) this.show(false);
  }

  /** Whether a window was drawn by the last run. */
  get hasWindow(): boolean {
    return !!this.renderer?.hasWindows();
  }

  show(on: boolean): void {
    if (this.el.hidden === !on) return;
    this.el.hidden = !on;
    this.onVisible(on);
  }

  destroy(): void {
    clearTimeout(this.sendTimer);
    this.renderer?.dispose();
    this.renderer = null;
  }

  private applyZoom() {
    const v = this.zoom.value;
    this.renderer?.setZoom(v === 'fit' ? 'fit' : Number(v));
  }

  /** Events are sent a few at a time: a mouse dragging over a canvas queues one per move. */
  private queueSend() {
    if (this.sendTimer) return;
    this.sendTimer = window.setTimeout(() => {
      this.sendTimer = 0;
      const events = this.renderer?.poll();
      if (events) this.onEvents(events);
    }, 10);
  }
}
