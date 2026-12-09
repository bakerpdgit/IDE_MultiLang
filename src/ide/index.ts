/**
 * The embeddable IDE: `mountIDE(element, options)` builds the whole thing inside `element` and
 * returns a handle for the page around it. Nothing here knows about the standalone site.
 */
import './ide.css';
import { h, toggle } from './dom';
import { CodeEditor } from './editor';
import { FileSet, isText } from './files';
import { FilesPanel } from './filesPanel';
import { DEFAULT_INPUT, LANGUAGES, WORKERS, language, type Language } from './languages';
import { OutputPane } from './output';
import { RunnerHost, familyOf, type RunOutcome } from './runner/host';
import type { LangId } from './runner/protocol';
import { SETTINGS, keys, openStore, type Store } from './storage';
import { TraceView } from './trace/view';
import { TkPane } from './tk/pane';

export type { LangId } from './runner/protocol';

export interface IdeOptions {
  /** Storage namespace: work is saved per problem. Default "solo". */
  problemId?: string;
  /** Which languages to offer (default: all). */
  languages?: LangId[];
  /** The language to start in (default: the last one used, else the first offered). */
  language?: LangId;
  /** Starter code per language, used when there is no saved code. */
  starterCode?: Partial<Record<LangId, string>>;
  /** The Test Input to start with (default: the saved one). */
  input?: string;
  /**
   * Where the `runtimes/` folder is served from. Default: the site multicoder.js came from (it sits in
   * that site's embed/ folder), or, on the MultiCoder site itself, the page's own folder.
   */
  runtimeBaseUrl?: string;
  /** Stop a run after this long (0: never). */
  timeLimitMs?: number;
  /** 'auto' follows the operating system. */
  theme?: 'light' | 'dark' | 'auto';
  /** Save code, input and kept files in the browser (default true). */
  persist?: boolean;
  /** Turn features off for a simpler embed. */
  features?: { files?: boolean; trace?: boolean };
  onChange?: (state: { language: LangId; code: string }) => void;
  onRunComplete?: (result: RunResult) => void;
}

export interface RunResult {
  language: LangId;
  exitCode: number;
  /** stopped, timeout, limit (too much output) or crashed — absent when the program ended by itself. */
  ended?: RunOutcome['ended'];
  output: string;
  ms: number;
}

export interface IdeHandle {
  getCode(): string;
  setCode(code: string): void;
  getLanguage(): LangId;
  /** Resolves once the language's saved code (or starter) is in the editor. */
  setLanguage(id: LangId): Promise<void>;
  getInput(): string;
  setInput(text: string): void;
  getOutput(): string;
  /** The data files as they stand (text files as strings, others as bytes). */
  getFiles(): { name: string; data: Uint8Array; text?: string; keep: boolean }[];
  /** Add or replace a data file (a string is saved as UTF-8). */
  setFile(name: string, content: string | Uint8Array, keep?: boolean): void;
  deleteFiles(names?: string[]): void;
  run(): Promise<RunResult>;
  stop(): void;
  setTheme(theme: 'light' | 'dark' | 'auto'): void;
  destroy(): void;
}

/** Set by the embed build (vite.embed.config.ts): the bundle lives in <site>/embed/. */
declare const __MC_EMBED__: boolean | undefined;

function defaultRuntimeBase(): string {
  if (typeof __MC_EMBED__ !== 'undefined' && __MC_EMBED__) return new URL('../', import.meta.url).href;
  return new URL('./', document.baseURI).href;
}

export function mountIDE(target: HTMLElement, options: IdeOptions = {}): IdeHandle {
  return new Ide(target, options).handle;
}

class Ide {
  readonly handle: IdeHandle;
  private root: HTMLElement;
  private langs: Language[];
  private lang: Language;
  private editor: CodeEditor;
  private host: RunnerHost;
  private output = new OutputPane();
  private trace = new TraceView();
  private tkPane = new TkPane();
  private files = new FileSet();
  private filesPanel: FilesPanel;
  private input: HTMLTextAreaElement;
  private select: HTMLSelectElement;
  private runBtn: HTMLButtonElement;
  private stopBtn: HTMLButtonElement;
  private status: HTMLElement;
  private traceSwitch: ReturnType<typeof toggle>;
  private filesSwitch: ReturnType<typeof toggle>;
  private echoSwitch: ReturnType<typeof toggle>;
  private outTab: HTMLButtonElement;
  private traceTab: HTMLButtonElement;
  private outBody: HTMLElement;
  private store: Promise<Store>;
  private k: ReturnType<typeof keys>;
  private persist: boolean;
  private saveTimer = 0;
  private running: Promise<RunResult> | null = null;
  private traceStale = false;
  private loading = new Map<string, string>();
  private media = window.matchMedia('(prefers-color-scheme: dark)');
  private themeChoice: 'light' | 'dark' | 'auto';
  private restored: Promise<void> = Promise.resolve();
  /** The last status a worker reported (loading, or why it failed), so ready can clear just that. */
  private workerStatus = '';

  constructor(
    target: HTMLElement,
    private readonly opts: IdeOptions,
  ) {
    this.persist = opts.persist !== false;
    this.k = keys(opts.problemId || 'solo');
    this.store = this.persist ? openStore() : Promise.resolve({ get: async () => undefined, set: async () => {}, del: async () => {} });
    this.langs = opts.languages?.length ? LANGUAGES.filter((l) => opts.languages!.includes(l.id)) : LANGUAGES;
    if (!this.langs.length) this.langs = LANGUAGES;
    this.lang = language(opts.language && this.langs.some((l) => l.id === opts.language) ? opts.language : this.langs[0]!.id);
    const base = opts.runtimeBaseUrl ? new URL(opts.runtimeBaseUrl, location.href).href : defaultRuntimeBase();
    this.host = new RunnerHost(base.endsWith('/') ? base : base + '/', WORKERS);
    this.host.onStatus = (family, text) => {
      if (text) this.loading.set(family, text);
      else this.loading.delete(family);
      if (this.running || familyOf(this.lang.id) !== family) return;
      // A worker becoming ready clears only its own loading message, never a run's result
      // ("Finished in …"): a JavaScript worker is replaced, and so becomes ready, after every run.
      if (!text && this.status.textContent !== this.workerStatus) return;
      this.workerStatus = text;
      this.setStatus(text, text.startsWith('Loading') ? 'busy' : text ? 'error' : '');
    };

    // ── toolbar ──
    this.select = h('select', { class: 'mlide-select', 'aria-label': 'Language' }, ...this.langs.map((l) => h('option', { value: l.id }, l.label)));
    this.select.addEventListener('change', () => void this.switchLanguage(language(this.select.value)));
    this.runBtn = h('button', { class: 'mlide-btn mlide-btn-run', title: 'Run (Ctrl+Enter or F5)', onclick: () => void this.run() }, h('span', { 'aria-hidden': 'true' }, '▶'), ' Run');
    this.stopBtn = h('button', { class: 'mlide-btn mlide-btn-stop', title: 'Stop and reset (Shift+F5)', disabled: true, onclick: () => this.stop() }, h('span', { 'aria-hidden': 'true' }, '■'), ' Stop');
    this.status = h('span', { class: 'mlide-status', role: 'status' });
    this.traceSwitch = toggle('Trace', 'Record every step of the next run, to replay its variables afterwards', (on) => void this.saveSetting(SETTINGS.trace, on));
    this.filesSwitch = toggle('Data files', 'Show the data files panel', (on) => this.showFiles(on));
    this.echoSwitch = toggle('Echo input', 'Show each line the program reads, as if it had been typed', (on) => void this.saveSetting(SETTINGS.echo, on));
    this.echoSwitch.input.checked = true;

    // ── editor and files ──
    const editorBox = h('div', { class: 'mlide-editor' });
    this.editor = new CodeEditor(editorBox, { onRun: () => void this.run(), onStop: () => this.stop() });
    this.editor.onChange = () => this.codeChanged();
    this.filesPanel = new FilesPanel(this.files, target);
    this.filesPanel.el.hidden = true;
    this.files.onChange = () => this.filesPanel.render();
    this.files.onKeptChange = (kept) => void this.store.then((s) => s.set(this.k.files, kept));

    // ── input and output ──
    this.input = h('textarea', { class: 'mlide-input-box', spellcheck: 'false', 'aria-label': 'Test Input', placeholder: 'Each line is one line of input for the program' });
    this.input.addEventListener('input', () => this.scheduleSave());
    this.outTab = h('button', { class: 'mlide-tab mlide-tab-on', role: 'tab', 'aria-selected': 'true', onclick: () => this.showTab('output') }, 'Output');
    this.traceTab = h('button', { class: 'mlide-tab', role: 'tab', 'aria-selected': 'false', hidden: true, onclick: () => this.showTab('trace') }, 'Trace');
    this.trace.el.hidden = true;
    this.trace.onStep = (step) => {
      this.editor.traceLine(step && !this.traceStale ? step.line : null);
      this.output.showUpTo(step ? step.out : null);
    };
    this.outBody = h('div', { class: 'mlide-out-body' }, this.output.el, this.trace.el);
    const copyBtn = h('button', { class: 'mlide-btn mlide-btn-small', title: 'Copy the output', onclick: () => void navigator.clipboard?.writeText(this.output.text()).then(() => flash(copyBtn, 'Copied'), () => flash(copyBtn, 'Copy failed')) }, 'Copy');

    const features = opts.features ?? {};
    const splitter = h('div', { class: 'mlide-splitter', role: 'separator', 'aria-orientation': 'horizontal', 'aria-label': 'Resize the editor', tabindex: '0' });
    this.tkPane.onEvents = (events) => this.host.tell({ type: 'tk-events', events });
    const main = h('div', { class: 'mlide-main' }, editorBox, this.tkPane.el, this.filesPanel.el);
    this.root = h(
      'div',
      { class: 'mlide' },
      h('div', { class: 'mlide-toolbar' },
        this.select, this.runBtn, this.stopBtn, this.status,
        h('span', { class: 'mlide-spacer' }),
        features.trace === false ? null : this.traceSwitch.el,
        features.files === false ? null : this.filesSwitch.el,
      ),
      main,
      splitter,
      h('div', { class: 'mlide-bottom' },
        h('section', { class: 'mlide-pane mlide-input-pane', 'aria-label': 'Test Input' },
          h('header', { class: 'mlide-pane-head' }, h('span', { class: 'mlide-pane-title' }, 'Test Input')),
          this.input,
        ),
        h('section', { class: 'mlide-pane mlide-output-pane' },
          h('header', { class: 'mlide-pane-head', role: 'tablist' }, this.outTab, this.traceTab, h('span', { class: 'mlide-spacer' }), this.echoSwitch.el, copyBtn),
          this.outBody,
        ),
      ),
    );
    target.replaceChildren(this.root);
    this.makeSplitter(splitter, main);

    this.themeChoice = opts.theme ?? 'auto';
    this.media.addEventListener('change', this.applyTheme);
    this.applyTheme();

    this.handle = {
      getCode: () => this.editor.code,
      setCode: (code) => {
        this.editor.code = code;
        this.scheduleSave();
      },
      getLanguage: () => this.lang.id,
      setLanguage: (id) => this.switchLanguage(language(id)),
      getInput: () => this.input.value,
      setInput: (text) => {
        this.input.value = text;
        this.scheduleSave();
      },
      getOutput: () => this.output.text(),
      getFiles: () =>
        this.files.files
          .filter((f) => f.badge !== 'deleted')
          .map((f) => ({ name: f.name, data: f.data, keep: f.keep, text: isText(f.data) ? new TextDecoder().decode(f.data) : undefined })),
      setFile: (name, content, keep) => this.files.put(name, typeof content === 'string' ? new TextEncoder().encode(content) : content, keep),
      deleteFiles: (names) => this.files.remove(names ?? this.files.files.map((f) => f.name)),
      run: () => this.run(),
      stop: () => this.stop(),
      setTheme: (t) => {
        this.themeChoice = t;
        this.applyTheme();
      },
      destroy: () => this.destroy(),
    };
    this.restored = this.restore();
  }

  // ── state ──

  private async restore() {
    const s = await this.store;
    const [savedLang, savedInput, kept, filesOn, traceOn, echoOn] = await Promise.all([
      s.get<string>(this.k.lang),
      s.get<string>(this.k.input),
      s.get<{ name: string; data: Uint8Array }[]>(this.k.files),
      s.get<boolean>(SETTINGS.filesPanel),
      s.get<boolean>(SETTINGS.trace),
      s.get<boolean>(SETTINGS.echo),
    ]);
    if (!this.opts.language && savedLang && this.langs.some((l) => l.id === savedLang)) this.lang = language(savedLang);
    this.select.value = this.lang.id;
    this.input.value = this.opts.input ?? savedInput ?? DEFAULT_INPUT;
    if (kept?.length) this.files.load(kept);
    if (filesOn && this.opts.features?.files !== false) {
      this.filesSwitch.input.checked = true;
      this.showFiles(true);
    }
    this.traceSwitch.input.checked = !!traceOn;
    if (echoOn !== undefined) this.echoSwitch.input.checked = echoOn;
    await this.loadCode(this.lang);
  }

  private async loadCode(lang: Language) {
    const s = await this.store;
    const saved = await s.get<string>(this.k.code(lang.id));
    this.editor.setLanguage(lang);
    this.editor.code = saved ?? this.opts.starterCode?.[lang.id] ?? lang.starter;
    this.updateTraceAvailability();
    this.host.prewarm(lang.family);
    const loading = this.loading.get(lang.family);
    this.setStatus(loading ?? '', loading ? 'busy' : '');
  }

  private async switchLanguage(lang: Language) {
    await this.restored;
    if (lang.id === this.lang.id) return;
    if (this.host.running) this.stop();
    await this.saveNow();
    this.lang = lang;
    this.select.value = lang.id;
    this.output.clear();
    this.tkPane.reset();
    this.clearTrace();
    void this.store.then((s) => s.set(this.k.lang, lang.id));
    await this.loadCode(lang);
    this.opts.onChange?.({ language: lang.id, code: this.editor.code });
  }

  private codeChanged() {
    this.scheduleSave();
    if (this.trace.hasSteps && !this.traceStale) {
      this.traceStale = true;
      this.editor.traceLine(null);
      this.traceTab.textContent = 'Trace (out of date)';
    }
    this.opts.onChange?.({ language: this.lang.id, code: this.editor.code });
  }

  private scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.saveNow(), 600);
  }

  private async saveNow() {
    clearTimeout(this.saveTimer);
    const s = await this.store;
    await Promise.all([s.set(this.k.code(this.lang.id), this.editor.code), s.set(this.k.input, this.input.value)]);
  }

  private async saveSetting(key: string, value: unknown) {
    (await this.store).set(key, value);
  }

  // ── running ──

  run(): Promise<RunResult> {
    if (this.running) return this.running;
    this.running = this.doRun().finally(() => (this.running = null));
    return this.running;
  }

  private async doRun(): Promise<RunResult> {
    const lang = this.lang;
    this.filesPanel.saveOpen();
    void this.saveNow();
    this.output.clear();
    this.clearTrace();
    this.showTab('output');
    this.editor.clearDiagnostics();
    this.tkPane.reset();
    this.setRunning(true);
    const loading = this.loading.get(lang.family);
    this.setStatus(loading ?? 'Running…', 'busy');
    const wantTrace = lang.trace && this.traceSwitch.input.checked && this.opts.features?.trace !== false;
    const started = performance.now();
    let traced = false;
    const outcome = await this.host.run(
      { lang: lang.id, code: this.editor.code, input: this.input.value, files: this.files.forRun(), trace: wantTrace, echo: this.echoSwitch.input.checked },
      {
        onMessage: (m) => {
          switch (m.type) {
            case 'out':
            case 'err':
            case 'echo':
            case 'info':
              this.output.append(m.type, m.s);
              break;
            case 'status':
              this.setStatus(m.text, 'busy');
              break;
            case 'diagnostics':
              this.editor.showDiagnostics(m.items);
              break;
            case 'files':
              this.files.applyRun(m.files);
              if (m.skipped?.length) this.output.append('info', `\n[Not read back (too many or too large): ${m.skipped.join(', ')}]`);
              break;
            case 'trace':
              this.trace.set(m.trace);
              traced = m.trace.steps.length > 0;
              break;
            case 'tk':
              this.tkPane.ops(m.ops);
              break;
          }
        },
      },
      this.opts.timeLimitMs ?? 0,
    );
    this.tkPane.end();
    const ms = performance.now() - started;
    const secs = ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
    const end = (text: string, kind: 'ok' | 'error') => {
      this.output.append('info', `${this.output.text().endsWith('\n') || !this.output.text() ? '' : '\n'}${text}\n`);
      this.setStatus(text.replace(/^\[|\]$/g, ''), kind);
    };
    switch (outcome.ended) {
      case 'stopped':
        end('[Stopped. The program was ended and its environment reset.]', 'error');
        break;
      case 'timeout':
        end(`[Stopped after the ${((this.opts.timeLimitMs ?? 0) / 1000).toFixed(0)} s time limit.]`, 'error');
        break;
      case 'limit':
        this.setStatus('Stopped: too much output', 'error');
        break;
      case 'crashed':
        end(`[The runtime failed: ${outcome.error ?? 'unknown error'}]`, 'error');
        break;
      default:
        if (outcome.error) this.output.append('err', `\n${outcome.error}\n`);
        end(outcome.exitCode === 0 ? `[Finished in ${secs}]` : `[Exited with code ${outcome.exitCode} after ${secs}]`, outcome.exitCode === 0 ? 'ok' : 'error');
    }
    this.setRunning(false);
    if (traced) {
      this.traceStale = false;
      this.traceTab.textContent = 'Trace';
      this.traceTab.hidden = false;
      this.showTab('trace');
    }
    const result: RunResult = { language: lang.id, exitCode: outcome.exitCode, ended: outcome.ended, output: this.output.text(), ms };
    this.opts.onRunComplete?.(result);
    return result;
  }

  private stop() {
    if (this.host.running) this.host.stop();
  }

  private setRunning(on: boolean) {
    this.runBtn.disabled = on;
    this.stopBtn.disabled = !on;
    this.select.disabled = on;
    this.filesPanel.setLocked(on);
    this.root.classList.toggle('mlide-running', on);
  }

  private setStatus(text: string, kind: '' | 'busy' | 'ok' | 'error') {
    this.status.textContent = text;
    this.status.className = `mlide-status${kind ? ` mlide-status-${kind}` : ''}`;
  }

  // ── panels ──

  private showFiles(on: boolean) {
    this.filesPanel.el.hidden = !on;
    this.root.classList.toggle('mlide-with-files', on);
    void this.saveSetting(SETTINGS.filesPanel, on);
  }

  private showTab(tab: 'output' | 'trace') {
    const trace = tab === 'trace' && this.trace.hasSteps;
    this.outTab.classList.toggle('mlide-tab-on', !trace);
    this.traceTab.classList.toggle('mlide-tab-on', trace);
    this.outTab.setAttribute('aria-selected', String(!trace));
    this.traceTab.setAttribute('aria-selected', String(trace));
    this.trace.el.hidden = !trace;
    this.outBody.classList.toggle('mlide-out-body-trace', trace);
    if (trace) this.trace.refresh();
    else {
      this.editor.traceLine(null);
      this.output.showUpTo(null);
    }
  }

  private clearTrace() {
    this.trace.clear();
    this.traceTab.hidden = true;
    this.traceStale = false;
    this.editor.traceLine(null);
    this.output.showUpTo(null);
  }

  private updateTraceAvailability() {
    const ok = this.lang.trace;
    this.traceSwitch.input.disabled = !ok;
    this.traceSwitch.el.title = ok ? 'Record every step of the next run, to replay its variables afterwards' : `A trace is not available for ${this.lang.label} yet`;
    this.traceSwitch.el.classList.toggle('mlide-disabled', !ok);
  }

  private makeSplitter(handle: HTMLElement, main: HTMLElement) {
    let startY = 0;
    let startH = 0;
    const move = (e: PointerEvent) => {
      const hgt = Math.max(120, Math.min(startH + e.clientY - startY, this.root.clientHeight - 160));
      main.style.flex = `0 0 ${hgt}px`;
    };
    handle.addEventListener('pointerdown', (e) => {
      startY = e.clientY;
      startH = main.getBoundingClientRect().height;
      handle.setPointerCapture(e.pointerId);
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', () => handle.removeEventListener('pointermove', move), { once: true });
    });
    handle.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      const cur = main.getBoundingClientRect().height;
      main.style.flex = `0 0 ${Math.max(120, cur + (e.key === 'ArrowUp' ? -24 : 24))}px`;
    });
  }

  private applyTheme = () => {
    const dark = this.themeChoice === 'dark' || (this.themeChoice === 'auto' && this.media.matches);
    this.root.dataset.theme = dark ? 'dark' : 'light';
  };

  private destroy() {
    void this.saveNow();
    this.media.removeEventListener('change', this.applyTheme);
    this.host.dispose();
    this.trace.destroy();
    this.tkPane.destroy();
    this.editor.destroy();
    this.root.remove();
  }
}

function flash(btn: HTMLButtonElement, text: string) {
  const old = btn.textContent;
  btn.textContent = text;
  setTimeout(() => (btn.textContent = old), 1200);
}
