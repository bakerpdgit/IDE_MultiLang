/**
 * The Data files panel: create, upload, edit, download and delete the files a program reads, and
 * see what each run wrote. A file is kept for the session; its "keep" switch saves it in the
 * browser so it survives a reload.
 */
import { confirmDialog, promptDialog } from './dialog';
import { download, formatBytes, h, toggle } from './dom';
import { FileSet, MAX_UPLOAD_BYTES, isText, validFileName } from './files';

const enc = new TextEncoder();
const dec = new TextDecoder();

export class FilesPanel {
  readonly el: HTMLElement;
  private list: HTMLUListElement;
  private viewer: HTMLElement;
  private selectAll: HTMLInputElement;
  private deleteBtn: HTMLButtonElement;
  private selected = new Set<string>();
  private open: string | null = null;
  private editor: HTMLTextAreaElement | null = null;
  private dirty = false;
  locked = false;

  constructor(
    private readonly files: FileSet,
    private readonly root: HTMLElement,
  ) {
    const upload = h('input', { type: 'file', multiple: true, hidden: true, 'aria-hidden': 'true' });
    upload.addEventListener('change', () => void this.upload(upload));
    this.selectAll = h('input', { type: 'checkbox', 'aria-label': 'Select all files' });
    this.selectAll.addEventListener('change', () => {
      this.selected = this.selectAll.checked ? new Set(this.files.files.map((f) => f.name)) : new Set();
      this.render();
    });
    this.deleteBtn = h('button', { class: 'mlide-btn mlide-btn-small', onclick: () => void this.deleteSelected() }, 'Delete');
    this.list = h('ul', { class: 'mlide-files-list', 'aria-label': 'Data files' });
    this.viewer = h('div', { class: 'mlide-file-viewer', hidden: true });
    this.el = h(
      'section',
      { class: 'mlide-files', 'aria-label': 'Data files' },
      h('header', { class: 'mlide-pane-head' },
        h('span', { class: 'mlide-pane-title' }, 'Data files'),
        h('span', { class: 'mlide-spacer' }),
        h('button', { class: 'mlide-btn mlide-btn-small', title: 'Create a new text file', onclick: () => void this.create() }, '+ New'),
        h('button', { class: 'mlide-btn mlide-btn-small', title: 'Upload files from your computer', onclick: () => upload.click() }, 'Upload'),
        upload,
      ),
      h('div', { class: 'mlide-files-bar' },
        h('label', { class: 'mlide-check' }, this.selectAll, 'Select all'),
        h('span', { class: 'mlide-spacer' }),
        this.deleteBtn,
      ),
      this.list,
      this.viewer,
      h('p', { class: 'mlide-files-hint' }, 'Files last for this session. Turn on ', h('b', {}, 'Keep'), ' to save one in this browser.'),
    );
    this.el.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault();
        this.el.classList.add('mlide-drop');
      }
    });
    this.el.addEventListener('dragleave', () => this.el.classList.remove('mlide-drop'));
    this.el.addEventListener('drop', (e) => {
      e.preventDefault();
      this.el.classList.remove('mlide-drop');
      if (e.dataTransfer?.files.length) void this.addFiles([...e.dataTransfer.files]);
    });
    this.render();
  }

  render(): void {
    const names = new Set(this.files.files.map((f) => f.name));
    for (const n of [...this.selected]) if (!names.has(n)) this.selected.delete(n);
    if (this.open && !names.has(this.open)) this.closeViewer();
    this.list.replaceChildren(
      ...this.files.files.map((f) => {
        const check = h('input', { type: 'checkbox', 'aria-label': `Select ${f.name}` });
        check.checked = this.selected.has(f.name);
        check.addEventListener('change', () => {
          if (check.checked) this.selected.add(f.name);
          else this.selected.delete(f.name);
          this.syncBar();
        });
        const keep = toggle('Keep', 'Keep this file in browser storage (it survives a reload)', (on) => this.files.setKeep(f.name, on));
        keep.input.checked = f.keep;
        keep.input.disabled = f.badge === 'deleted';
        keep.input.setAttribute('aria-label', `Keep ${f.name} in this browser`);
        return h('li', { class: `mlide-file${f.badge ? ` mlide-file-${f.badge}` : ''}${this.open === f.name ? ' mlide-file-open' : ''}` },
          check,
          h('button', { class: 'mlide-file-name', title: f.badge === 'deleted' ? 'Deleted by the last run' : 'Open', onclick: () => this.show(f.name), disabled: f.badge === 'deleted' }, f.name),
          f.badge ? h('span', { class: `mlide-badge mlide-badge-${f.badge}` }, f.badge) : null,
          h('span', { class: 'mlide-file-size' }, formatBytes(f.data.length)),
          keep.el,
          h('button', { class: 'mlide-icon-btn', title: `Download ${f.name}`, 'aria-label': `Download ${f.name}`, onclick: () => download(f.name, f.data) }, '⤓'),
          h('button', { class: 'mlide-icon-btn', title: `Delete ${f.name}`, 'aria-label': `Delete ${f.name}`, onclick: () => this.files.remove([f.name]) }, '×'),
        );
      }),
    );
    if (!this.files.files.length) this.list.append(h('li', { class: 'mlide-files-empty' }, 'No files yet. Create one with + New, upload one, or drop files here.'));
    if (this.open) this.refreshViewer();
    this.syncBar();
  }

  private syncBar() {
    const n = this.files.files.length;
    this.selectAll.checked = n > 0 && this.selected.size === n;
    this.selectAll.indeterminate = this.selected.size > 0 && this.selected.size < n;
    this.selectAll.disabled = n === 0;
    this.deleteBtn.disabled = this.selected.size === 0;
    this.deleteBtn.textContent = this.selected.size > 1 ? `Delete ${this.selected.size}` : 'Delete';
  }

  private async create() {
    const name = await promptDialog(this.root, 'New file', 'File name', 'data.txt', (v) => validFileName(v) ?? (this.files.get(v.trim()) ? 'A file with that name already exists.' : null));
    if (!name) return;
    this.files.put(name, new Uint8Array());
    this.show(name);
    this.editor?.focus();
  }

  private async upload(input: HTMLInputElement) {
    await this.addFiles([...(input.files ?? [])]);
    input.value = '';
  }

  private async addFiles(list: File[]) {
    const tooBig: string[] = [];
    for (const file of list) {
      if (file.size > MAX_UPLOAD_BYTES) {
        tooBig.push(file.name);
        continue;
      }
      this.files.put(file.name, new Uint8Array(await file.arrayBuffer()));
    }
    if (tooBig.length) await confirmDialog(this.root, 'Too big', `${tooBig.join(', ')} ${tooBig.length > 1 ? 'are' : 'is'} over ${formatBytes(MAX_UPLOAD_BYTES)} and was not added.`, 'OK');
  }

  private async deleteSelected() {
    const names = [...this.selected];
    if (!names.length) return;
    const all = names.length === this.files.files.length;
    const what = names.length === 1 ? names[0]! : all ? `all ${names.length} files` : `${names.length} files`;
    if (!(await confirmDialog(this.root, 'Delete files', `Delete ${what}? This cannot be undone.`, 'Delete'))) return;
    this.selected.clear();
    this.files.remove(names);
  }

  private show(name: string) {
    this.saveOpen();
    this.open = name;
    this.dirty = false;
    this.render();
  }

  private refreshViewer() {
    const f = this.open ? this.files.get(this.open) : undefined;
    if (!f) return this.closeViewer();
    if (this.dirty && this.editor) return; // do not throw away typing on a re-render
    this.viewer.hidden = false;
    const close = h('button', { class: 'mlide-icon-btn', title: 'Close', 'aria-label': 'Close file', onclick: () => (this.saveOpen(), this.closeViewer(), this.render()) }, '×');
    if (isText(f.data)) {
      const ta = h('textarea', { class: 'mlide-file-text', spellcheck: 'false', 'aria-label': `Contents of ${f.name}` });
      ta.value = dec.decode(f.data);
      ta.readOnly = this.locked;
      ta.addEventListener('input', () => {
        this.dirty = true;
      });
      ta.addEventListener('blur', () => this.saveOpen());
      this.editor = ta;
      this.viewer.replaceChildren(h('div', { class: 'mlide-file-viewer-head' }, h('span', {}, f.name), h('span', { class: 'mlide-spacer' }), close), ta);
    } else {
      this.editor = null;
      this.viewer.replaceChildren(
        h('div', { class: 'mlide-file-viewer-head' }, h('span', {}, f.name), h('span', { class: 'mlide-spacer' }), close),
        h('p', { class: 'mlide-files-hint' }, `Binary file, ${formatBytes(f.data.length)}. `, h('button', { class: 'mlide-link', onclick: () => download(f.name, f.data) }, 'Download')),
      );
    }
  }

  /** Write the open file's edits back (on blur, before a run, on close). */
  saveOpen(): void {
    if (!this.open || !this.editor || !this.dirty) return;
    this.dirty = false;
    this.files.put(this.open, enc.encode(this.editor.value));
  }

  private closeViewer() {
    this.open = null;
    this.editor = null;
    this.dirty = false;
    this.viewer.hidden = true;
    this.viewer.replaceChildren();
  }

  setLocked(on: boolean): void {
    this.locked = on;
    if (this.editor) this.editor.readOnly = on;
  }
}
