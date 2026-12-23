/** The History panel: recent programs, newest first, each with its language, when it was last changed and a line of it. */
import { h } from '../dom';
import { language } from '../languages';
import type { LangId } from '../runner/protocol';
import { KEEP_CHOICES, timeLabel, type HistoryItem } from './store';

const BADGES: Record<LangId, string> = { python: 'Py', javascript: 'JS', java: 'Java', cpp: 'C++', csharp: 'C#', vb: 'VB' };

export class HistoryPanel {
  readonly el: HTMLElement;
  private list = h('ul', { class: 'mlide-history-list', 'aria-label': 'Recent programs' });
  private keep: HTMLSelectElement;
  private locked = false;
  onOpen: (id: string) => void = () => {};
  onReset: (id: string) => void = () => {};
  onDelete: (id: string) => void = () => {};
  onKeep: (n: number) => void = () => {};

  constructor() {
    this.keep = h('select', { class: 'mlide-history-keep', title: 'When there are more, the oldest are deleted' }, ...KEEP_CHOICES.map((n) => h('option', { value: n }, String(n))));
    this.keep.addEventListener('change', () => this.onKeep(Number(this.keep.value)));
    this.el = h('section', { class: 'mlide-history', 'aria-label': 'History' },
      h('header', { class: 'mlide-pane-head' }, h('span', { class: 'mlide-pane-title' }, 'History'), h('span', { class: 'mlide-spacer' }), h('label', { class: 'mlide-check' }, 'Keep last', this.keep)),
      this.list,
      h('p', { class: 'mlide-files-hint' }, 'Saved in this browser as you type.'),
    );
  }

  /** `unsaved` is the language of a new program on screen that is not in the list yet. */
  render(items: HistoryItem[], current: string, keep: number, unsaved: LangId | null): void {
    this.keep.value = String(keep);
    const badge = (lang: LangId) => h('span', { class: `mlide-lang mlide-lang-${lang}`, title: language(lang).label }, BADGES[lang]);
    const rows = items.map((x) => {
      const time = timeLabel(x.time);
      const on = x.id === current;
      return h('li', { class: `mlide-history-item${on ? ' mlide-history-on' : ''}` },
        h('button', { class: 'mlide-history-open', disabled: this.locked, 'aria-current': on ? 'true' : null, onclick: () => this.onOpen(x.id) },
          badge(x.lang),
          h('span', { class: 'mlide-history-text' },
            h('span', { class: 'mlide-history-time' }, time),
            x.shared ? h('span', { class: 'mlide-history-shared' }, `Shared: ${x.shared.what}`) : null,
            h('span', { class: 'mlide-history-line' }, x.preview),
          ),
        ),
        x.shared?.original ? h('button', { class: 'mlide-icon-btn', disabled: this.locked, title: 'Reset to the original', 'aria-label': `Reset to the original: ${x.shared.what}, ${time}`, onclick: () => this.onReset(x.id) }, '↺') : null,
        h('button', { class: 'mlide-icon-btn', disabled: this.locked, title: 'Delete this program', 'aria-label': `Delete the ${language(x.lang).label} program from ${time}`, onclick: () => this.onDelete(x.id) }, '×'),
      );
    });
    if (unsaved)
      rows.unshift(h('li', { class: 'mlide-history-item mlide-history-on' }, h('span', { class: 'mlide-history-open' }, badge(unsaved), h('span', { class: 'mlide-history-text' }, h('span', { class: 'mlide-history-time' }, 'New program'), h('span', { class: 'mlide-history-line' }, 'Added once you change it')))));
    this.list.replaceChildren(...rows);
  }

  setLocked(on: boolean): void {
    this.locked = on;
    for (const b of this.list.querySelectorAll('button')) b.disabled = on;
  }
}
