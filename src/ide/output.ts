/**
 * The output pane. Text arrives in pieces (program output, errors, echoed input, the IDE's own
 * notes) and is drawn at most once a frame, so a program printing in a tight loop cannot make
 * the page stutter. While a trace is replayed it shows only what had been printed by that step.
 */
import { h } from './dom';

export type OutKind = 'out' | 'err' | 'echo' | 'info';

interface Piece {
  kind: OutKind;
  s: string;
}

export class OutputPane {
  readonly el: HTMLPreElement;
  private pieces: Piece[] = [];
  private queued: Piece[] = [];
  private frame = 0;
  private limit: number | null = null;

  constructor(label = 'Output', cls = 'mlide-output') {
    this.el = h('pre', { class: cls, 'aria-live': 'polite', tabindex: '0', 'aria-label': label });
  }

  clear(): void {
    this.pieces = [];
    this.queued = [];
    this.limit = null;
    this.el.replaceChildren();
  }

  append(kind: OutKind, s: string): void {
    if (!s) return;
    const last = this.pieces[this.pieces.length - 1];
    if (last && last.kind === kind) last.s += s;
    else this.pieces.push({ kind, s });
    if (this.limit !== null) return;
    this.queued.push({ kind, s });
    if (!this.frame) this.frame = requestAnimationFrame(() => this.flush());
  }

  private flush() {
    this.frame = 0;
    const atBottom = this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 24;
    const frag = document.createDocumentFragment();
    for (const p of this.queued) {
      const lastEl = (frag.lastChild ?? this.el.lastChild) as HTMLElement | null;
      if (lastEl && lastEl.dataset?.kind === p.kind) lastEl.append(p.s);
      else frag.append(this.span(p));
    }
    this.queued = [];
    this.el.append(frag);
    if (atBottom) this.el.scrollTop = this.el.scrollHeight;
  }

  private span(p: Piece): HTMLSpanElement {
    const el = h('span', { class: `mlide-out-${p.kind}` }, p.s);
    el.dataset.kind = p.kind;
    return el;
  }

  /** Everything the program printed, as plain text (what Copy copies); with notes, the IDE's too. */
  text(withNotes = false): string {
    return this.pieces.filter((p) => withNotes || p.kind !== 'info').map((p) => p.s).join('');
  }

  /**
   * Show only the first `chars` characters of the program's output (out, err and echo, as a
   * trace step counts them), or everything again with null.
   */
  showUpTo(chars: number | null): void {
    if (chars === this.limit) return;
    this.limit = chars;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.queued = [];
    const frag = document.createDocumentFragment();
    let left = chars ?? Infinity;
    for (const p of this.pieces) {
      if (p.kind === 'info') {
        if (chars === null) frag.append(this.span(p));
        continue;
      }
      if (left <= 0) break;
      const s = p.s.length <= left ? p.s : p.s.slice(0, left);
      left -= s.length;
      frag.append(this.span({ kind: p.kind, s }));
    }
    this.el.replaceChildren(frag);
    this.el.scrollTop = this.el.scrollHeight;
  }
}
