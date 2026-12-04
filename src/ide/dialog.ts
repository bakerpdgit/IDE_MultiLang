/** In-page dialogs (never the browser's alert / confirm / prompt), themed with the IDE. */
import { h } from './dom';

function open(root: HTMLElement, build: (close: (v: unknown) => void) => HTMLElement[]): Promise<unknown> {
  return new Promise((resolve) => {
    const dlg = h('dialog', { class: 'mlide-dialog' });
    let done = false;
    const close = (v: unknown) => {
      if (done) return;
      done = true;
      dlg.close();
      dlg.remove();
      resolve(v);
    };
    dlg.append(...build(close));
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault();
      close(null);
    });
    root.append(dlg);
    dlg.showModal();
    dlg.querySelector<HTMLElement>('[autofocus]')?.focus();
  });
}

export function confirmDialog(root: HTMLElement, title: string, message: string, ok = 'OK'): Promise<boolean> {
  return open(root, (close) => [
    h('h3', {}, title),
    h('p', {}, message),
    h('div', { class: 'mlide-dialog-buttons' },
      h('button', { class: 'mlide-btn', onclick: () => close(false) }, 'Cancel'),
      h('button', { class: 'mlide-btn mlide-btn-danger', autofocus: true, onclick: () => close(true) }, ok),
    ),
  ]).then((v) => v === true);
}

export function promptDialog(root: HTMLElement, title: string, label: string, value: string, validate: (v: string) => string | null): Promise<string | null> {
  return open(root, (close) => {
    const input = h('input', { class: 'mlide-input', value, autofocus: true, spellcheck: 'false', 'aria-label': label });
    const err = h('p', { class: 'mlide-dialog-error', role: 'alert' });
    const submit = () => {
      const problem = validate(input.value);
      if (problem) {
        err.textContent = problem;
        return;
      }
      close(input.value.trim());
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        // Otherwise the keypress lands in whatever takes focus once the dialog closes.
        e.preventDefault();
        submit();
      }
    });
    return [
      h('h3', {}, title),
      h('label', { class: 'mlide-dialog-label' }, label, input),
      err,
      h('div', { class: 'mlide-dialog-buttons' },
        h('button', { class: 'mlide-btn', onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'mlide-btn mlide-btn-primary', onclick: submit }, 'OK'),
      ),
    ];
  }) as Promise<string | null>;
}
