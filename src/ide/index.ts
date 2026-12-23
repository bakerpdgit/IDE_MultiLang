/**
 * The embeddable IDE: `mountIDE(element, options)` builds the whole thing inside `element` and
 * returns a handle for the page around it. Nothing here knows about the standalone site.
 */
import './ide.css';
import { h, toggle } from './dom';
import { CodeEditor } from './editor';
import { FileSet, isText, type DataFile, type KeptFile } from './files';
import { FilesPanel } from './filesPanel';
import { DEFAULT_INPUT, LANGUAGES, WORKERS, language, type Language } from './languages';
import { OutputPane } from './output';
import { RunnerHost, familyOf, type RunOutcome } from './runner/host';
import type { LangId } from './runner/protocol';
import { SETTINGS, keys, openStore, type Store } from './storage';
import { describeEnding } from './ending';
import { firstBreakpoint, move, type Move } from './trace/debug';
import { TraceStore } from './trace/deltas';
import { TRACE_DEFAULT_STEPS, clampTraceSteps } from './trace/format';
import { TraceToolbar, type ToolbarPosition } from './trace/toolbar';
import { TraceView } from './trace/view';
import { TkPane } from './tk/pane';
import { completionFor } from './complete';
import { JediClient } from './complete/jedi';
import { confirmDialog } from './dialog';
import { HistoryPanel } from './history/panel';
import { ProgramHistory, type HistoryItem, type Program } from './history/store';

export type { LangId } from './runner/protocol';

/** A program from elsewhere (a share link), to be added to the history. */
export interface SharedProgram {
  language: LangId;
  code: string;
  input?: string;
  files?: { name: string; data: Uint8Array }[];
  /** The same for the same link, so an untouched copy is brought up to date rather than repeated. */
  key: string;
  /** What the History panel calls it: "main.py from a GitHub gist". */
  what: string;
  /** If it is hosted somewhere: handed back to `HistoryOptions.refetch` for its current version. */
  link?: string;
}

export interface HistoryOptions {
  /** Open this program from the history, if it is still there. */
  openId?: string;
  /** Otherwise fetch this one, add it and open it. If it rejects, the last program opens as usual. */
  shared?: () => Promise<SharedProgram>;
  /** Fetches a hosted program again, when the visitor resets their copy. Rejects, in words, if it cannot be had. */
  refetch?: (link: string) => Promise<SharedProgram>;
  /** A program is on screen: its id in the history, or null for a new one not in it yet. */
  onOpen?: (id: string | null) => void;
}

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
  /**
   * The most steps a trace records (default 5,000; 1,000 to 50,000). Recording also stops at 64 MB,
   * whatever this says.
   */
  traceMaxSteps?: number;
  /**
   * Suggestions as you type (default true): Jedi for Python, keywords, templates and the program's
   * own names elsewhere. False means none at all, not even keywords (a competition may want that).
   */
  autocomplete?: boolean;
  /** Turn features off for a simpler embed. */
  features?: { files?: boolean; trace?: boolean };
  /**
   * Keep a history of recent programs, with a New button and a History panel (default false: one
   * program per language). It needs `persist`.
   */
  history?: boolean | HistoryOptions;
  /**
   * Whether the output pane shows each input line as the program reads it (the Echo input switch).
   * Set, it overrides the user's saved choice when the IDE loads. Display only: `stdout` never holds echoes.
   */
  echo?: boolean;
  onChange?: (state: { language: LangId; code: string }) => void;
  onRunComplete?: (result: RunResult) => void;
}

export interface RunResult {
  language: LangId;
  exitCode: number;
  /** stopped, timeout, limit (too much output) or crashed — absent when the program ended by itself. */
  ended?: RunOutcome['ended'];
  /** Why the program ended, from its runtime (absent when the page ended it). */
  reason?: RunOutcome['reason'];
  /** How the run ended, in words (as the status line shows it). */
  summary: string;
  /** Everything the output pane shows: printed output, errors, echoed input and the IDE's own notes. */
  output: string;
  /**
   * Only what the program wrote to standard output, whatever the Echo switch says: no echoed input,
   * no stderr, no compile errors, no "[Finished in …]". Cut short with the output if the run hit
   * the output limit (`ended: 'limit'`).
   */
  stdout: string;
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
  /** The most steps a trace records from the next run on (clamped to 1,000–50,000). */
  setTraceMaxSteps(n: number): void;
  /** Lines with a breakpoint in the current language. */
  getBreakpoints(): number[];
  setBreakpoints(lines: number[]): void;
  /** End Post-Run Trace Mode, back to editing. */
  exitTrace(): void;
  /** Start a new program in the current language (needs the `history` option). */
  newProgram(): Promise<void>;
  /** Switch suggestions on or off, at once. */
  setAutocomplete(on: boolean): void;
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
  /** Everything the run reported as an error, in full: not cut back by the trace. */
  private errors = new OutputPane('Errors', 'mlide-errors');
  private trace = new TraceView();
  private toolbar: TraceToolbar;
  /** Post-Run Trace Mode: a recorded run is being replayed, and the editor is read-only. */
  private traceMode = false;
  /** Why the last run ended, shown on the toolbar when it ended early. */
  private endNote = '';
  private traceMax: number;
  /** Breakpoints are being put back from storage (so they do not switch Trace on). */
  private restoringBreakpoints = false;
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
  private errTab: HTMLButtonElement;
  private tab: 'output' | 'trace' | 'errors' = 'output';
  /** The status line's text, without its "(see errors)". */
  private statusText = '';
  private outBody: HTMLElement;
  /** The divider between a trace and the output beside it. */
  private outSplit: HTMLElement;
  private store: Promise<Store>;
  private k: ReturnType<typeof keys>;
  private persist: boolean;
  private saveTimer = 0;
  private running: Promise<RunResult> | null = null;
  private loading = new Map<string, string>();
  private media = window.matchMedia('(prefers-color-scheme: dark)');
  private themeChoice: 'light' | 'dark' | 'auto';
  private restored: Promise<void> = Promise.resolve();
  /** The saved program is in the editor: until then there is nothing of the user's to save. */
  private loaded = false;
  private history: ProgramHistory | null = null;
  private historyOpts: HistoryOptions | null;
  private historyPanel = new HistoryPanel();
  private historyBtn: HTMLButtonElement;
  private newBtn: HTMLButtonElement;
  /** The program on screen, when there is a history. */
  private entry = {
    id: '',
    /** It is in the history (a new program goes in once it is changed). */
    stored: false,
    /** Made with New and not changed yet: choosing a language changes it, rather than going to another program. */
    fresh: false,
    shared: undefined as HistoryItem['shared'],
    untouched: false,
    time: 0,
    /** As last stored. */
    code: '',
    input: '',
    breakpoints: '',
    filesChanged: false,
    /** Changed since it last ran: running it then brings it to the top. */
    changed: false,
  };
  /** Each program's data files for this session, kept or not, once it has been left. */
  private sessionFiles = new Map<string, DataFile[]>();
  /** The last status a worker reported (loading, or why it failed), so ready can clear just that. */
  private workerStatus = '';
  private autocomplete: boolean;
  /** Python's suggestions: Jedi in a worker of its own, never a run's. */
  private jedi: JediClient;

  constructor(
    target: HTMLElement,
    private readonly opts: IdeOptions,
  ) {
    this.persist = opts.persist !== false;
    this.k = keys(opts.problemId || 'solo');
    this.store = this.persist ? openStore() : Promise.resolve({ get: async () => undefined, set: async () => {}, del: async () => {}, update: async (_k, fn) => fn(undefined) });
    this.historyOpts = !opts.history || !this.persist ? null : opts.history === true ? {} : opts.history;
    this.langs = opts.languages?.length ? LANGUAGES.filter((l) => opts.languages!.includes(l.id)) : LANGUAGES;
    if (!this.langs.length) this.langs = LANGUAGES;
    this.lang = language(opts.language && this.langs.some((l) => l.id === opts.language) ? opts.language : this.langs[0]!.id);
    this.traceMax = clampTraceSteps(opts.traceMaxSteps ?? TRACE_DEFAULT_STEPS);
    const base = opts.runtimeBaseUrl ? new URL(opts.runtimeBaseUrl, location.href).href : defaultRuntimeBase();
    this.host = new RunnerHost(base.endsWith('/') ? base : base + '/', WORKERS);
    this.autocomplete = opts.autocomplete !== false;
    this.jedi = new JediClient(base.endsWith('/') ? base : base + '/');
    this.host.onStatus = (family, text) => {
      if (text) this.loading.set(family, text);
      else this.loading.delete(family);
      if (this.running || familyOf(this.lang.id) !== family) return;
      // A worker becoming ready clears only its own loading message, never a run's result
      // ("Finished in …"): a JavaScript worker is replaced, and so becomes ready, after every run.
      if (!text && this.statusText !== this.workerStatus) return;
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
    this.echoSwitch.input.checked = opts.echo ?? true;

    this.historyBtn = h('button', { class: 'mlide-btn mlide-btn-icon', title: 'History: your recent programs', 'aria-label': 'History', 'aria-expanded': 'false', onclick: () => this.showHistory(this.historyPanel.el.hidden === true) }, icon('M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3.5 2'));
    this.newBtn = h('button', { class: 'mlide-btn mlide-btn-icon', title: 'New program (this one stays in the history)', 'aria-label': 'New program', onclick: () => void this.newProgram() }, icon('M14 3H6v18h12V7zM14 3v4h4M12 11v6M9 14h6'));
    this.historyPanel.el.hidden = true;
    this.historyPanel.onOpen = (id) => void this.openItem(id);
    this.historyPanel.onReset = (id) => void this.resetItem(id);
    this.historyPanel.onDelete = (id) => void this.deleteItem(id);
    this.historyPanel.onKeep = (n) => void this.setKeep(n);

    // ── editor and files ──
    const editorBox = h('div', { class: 'mlide-editor' });
    this.editor = new CodeEditor(editorBox, { onRun: () => void this.run(), onStop: () => this.stop() });
    this.editor.onChange = () => this.codeChanged();
    this.editor.onBreakpoints = (lines) => this.breakpointsChanged(lines);
    // Jedi loads only once someone is about to type Python.
    editorBox.addEventListener('focusin', () => {
      if (this.autocomplete && this.lang.id === 'python') this.jedi.startSoon();
    });
    // Typing in trace mode does nothing (the editor is read-only): say how to get back to editing.
    editorBox.addEventListener('keydown', (e) => {
      if (!this.traceMode || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete' || e.key === 'Enter') this.setStatus('Post-Run Trace Mode: press Exit (or Esc) to edit again', 'busy');
    }, true);
    this.filesPanel = new FilesPanel(this.files, target);
    this.filesPanel.el.hidden = true;
    this.files.onChange = () => {
      this.filesPanel.render();
      this.sendModulesToJedi();
    };
    this.files.onKeptChange = (kept) => {
      if (this.historyOpts) {
        this.entry.filesChanged = true;
        this.scheduleSave();
      } else void this.store.then((s) => s.set(this.k.files, kept));
    };

    // ── input and output ──
    this.input = h('textarea', { class: 'mlide-input-box', spellcheck: 'false', 'aria-label': 'Test Input', placeholder: 'Each line is one line of input for the program' });
    this.input.addEventListener('input', () => this.scheduleSave());
    this.outTab = h('button', { class: 'mlide-tab mlide-tab-on', role: 'tab', 'aria-selected': 'true', onclick: () => this.showTab('output') }, 'Output');
    this.traceTab = h('button', { class: 'mlide-tab', role: 'tab', 'aria-selected': 'false', hidden: true, onclick: () => this.showTab('trace') }, 'Trace');
    this.errTab = h('button', { class: 'mlide-tab mlide-tab-errors', role: 'tab', 'aria-selected': 'false', hidden: true, onclick: () => this.showTab('errors') }, 'Errors');
    this.trace.el.hidden = true;
    this.errors.el.hidden = true;
    this.trace.onStep = (step) => {
      this.editor.traceLine(step ? step.line : null);
      this.output.showUpTo(step ? step.out : null);
      this.layoutTrace();
      this.updateToolbar();
    };
    this.trace.onFrameLine = (line) => this.editor.traceLine(line ?? this.trace.steps?.raw(this.trace.index).line ?? null);
    this.outSplit = h('div', { class: 'mlide-vsplit', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': 'Resize the output beside the trace', tabindex: '0', hidden: true });
    this.outBody = h('div', { class: 'mlide-out-body' }, this.output.el, this.trace.el, this.outSplit, this.errors.el);
    this.makeOutputSplitter();
    const copyBtn = h('button', { class: 'mlide-btn mlide-btn-small', title: 'Copy the output (or the errors, on the Errors tab)', onclick: () => void navigator.clipboard?.writeText(this.tab === 'errors' ? this.errors.text(true) : this.output.text()).then(() => flash(copyBtn, 'Copied'), () => flash(copyBtn, 'Copy failed')) }, 'Copy');

    const features = opts.features ?? {};
    const splitter = h('div', { class: 'mlide-splitter', role: 'separator', 'aria-orientation': 'horizontal', 'aria-label': 'Resize the editor', tabindex: '0' });
    this.tkPane.onEvents = (events) => this.host.tell({ type: 'tk-events', events });
    const main = h('div', { class: 'mlide-main' }, this.historyOpts ? this.historyPanel.el : null, editorBox, this.tkPane.el, this.filesPanel.el);
    this.root = h(
      'div',
      { class: 'mlide' },
      h('div', { class: 'mlide-toolbar' },
        ...(this.historyOpts ? [this.historyBtn, this.newBtn] : []),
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
          h('header', { class: 'mlide-pane-head', role: 'tablist' }, this.outTab, this.traceTab, this.errTab, h('span', { class: 'mlide-spacer' }), this.echoSwitch.el, copyBtn),
          this.outBody,
        ),
      ),
    );
    this.toolbar = new TraceToolbar(this.root);
    this.toolbar.onMove = (how) => this.traceMove(how);
    this.toolbar.onExit = () => this.exitTrace();
    this.toolbar.onPlaced = (pos) => void this.saveSetting(SETTINGS.traceToolbar, pos);
    this.root.append(this.toolbar.el);
    this.root.addEventListener('keydown', this.traceKeys);
    target.replaceChildren(this.root);
    this.makeSplitter(splitter, main);

    document.addEventListener('visibilitychange', this.visibility);
    this.themeChoice = opts.theme ?? 'auto';
    this.media.addEventListener('change', this.applyTheme);
    this.applyTheme();

    this.handle = {
      getCode: () => this.editor.code,
      setCode: (code) => {
        if (this.traceMode) this.exitTrace();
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
      setTraceMaxSteps: (n) => {
        this.traceMax = clampTraceSteps(n);
      },
      getBreakpoints: () => this.editor.breakpoints,
      setBreakpoints: (lines) => this.editor.setBreakpoints(lines),
      exitTrace: () => this.exitTrace(),
      newProgram: () => this.newProgram(),
      setAutocomplete: (on) => {
        this.autocomplete = on;
        this.applyCompletion();
      },
      destroy: () => this.destroy(),
    };
    this.restored = this.restore().then(() => void (this.loaded = true));
  }

  // ── state ──

  private async restore() {
    const s = await this.store;
    const [savedLang, savedInput, kept, filesOn, traceOn, echoOn, toolbarAt, outShare] = await Promise.all([
      s.get<string>(this.k.lang),
      s.get<string>(this.k.input),
      s.get<{ name: string; data: Uint8Array }[]>(this.k.files),
      s.get<boolean>(SETTINGS.filesPanel),
      s.get<boolean>(SETTINGS.trace),
      s.get<boolean>(SETTINGS.echo),
      s.get<ToolbarPosition>(SETTINGS.traceToolbar),
      s.get<number>(SETTINGS.traceOutput),
    ]);
    if (typeof outShare === 'number') this.setOutputShare(outShare);
    if (toolbarAt && typeof toolbarAt.x === 'number' && typeof toolbarAt.y === 'number') this.toolbar.setPosition(toolbarAt);
    this.traceSwitch.input.checked = !!traceOn;
    if (echoOn !== undefined && this.opts.echo === undefined) this.echoSwitch.input.checked = echoOn;
    if (filesOn && this.opts.features?.files !== false) {
      this.filesSwitch.input.checked = true;
      this.showFiles(true);
    }
    if (this.historyOpts) return this.restoreHistory(s, this.historyOpts);
    if (!this.opts.language && savedLang && this.langs.some((l) => l.id === savedLang)) this.lang = language(savedLang);
    this.select.value = this.lang.id;
    this.input.value = this.opts.input ?? savedInput ?? DEFAULT_INPUT;
    if (kept?.length) this.files.load(kept);
    await this.loadCode(this.lang);
  }

  private async loadCode(lang: Language) {
    const s = await this.store;
    const [saved, bps] = await Promise.all([s.get<string>(this.k.code(lang.id)), s.get<number[]>(this.k.breakpoints(lang.id))]);
    this.fillEditor(lang, saved ?? this.starter(lang), saved !== undefined && Array.isArray(bps) ? bps : []);
  }

  private starter = (lang: Language) => this.opts.starterCode?.[lang.id] ?? lang.starter;

  private fillEditor(lang: Language, code: string, breakpoints: number[]) {
    this.editor.setLanguage(lang);
    this.applyCompletion();
    this.restoringBreakpoints = true;
    this.editor.open(code);
    this.editor.setBreakpoints(breakpoints);
    this.restoringBreakpoints = false;
    this.updateTraceAvailability();
    this.host.prewarm(lang.family);
    const loading = this.loading.get(lang.family);
    this.setStatus(loading ?? '', loading ? 'busy' : '');
  }

  private async switchLanguage(lang: Language) {
    await this.restored;
    if (lang.id === this.lang.id) return;
    if (this.history) return this.switchInHistory(lang);
    if (this.host.running) this.stop();
    await this.saveNow();
    this.lang = lang;
    this.select.value = lang.id;
    this.clearRun();
    void this.store.then((s) => s.set(this.k.lang, lang.id));
    await this.loadCode(lang);
    this.opts.onChange?.({ language: lang.id, code: this.editor.code });
  }

  /** Nothing left on screen of the last run. */
  private clearRun() {
    this.output.clear();
    this.clearErrors();
    this.tkPane.reset();
    this.clearTrace();
  }

  // ── the history ──

  private currentKey = () => `${this.opts.problemId || 'solo'}:history:current`;

  private async restoreHistory(s: Store, o: HistoryOptions) {
    const history = new ProgramHistory(s, this.opts.problemId || 'solo');
    const [current, panel] = await Promise.all([s.get<{ id: string | null; lang: LangId }>(this.currentKey()), s.get<boolean>(SETTINGS.historyPanel), history.load(this.langs.map((l) => [l.id, this.starter(l)]))]);
    this.history = history;
    if (panel) this.showHistory(true);
    if (o.openId && (await this.openItem(o.openId))) return;
    if (o.shared) {
      this.setStatus('Opening the shared program…', 'busy');
      this.setRunning(true);
      this.stopBtn.disabled = true;
      this.editor.setReadOnly(true);
      const p = await o.shared().catch(() => null);
      this.setRunning(false);
      this.editor.setReadOnly(false);
      this.setStatus('', '');
      if (p && this.langs.some((l) => l.id === p.language)) return this.openShared(history, p);
    }
    if (current?.id && (await this.openItem(current.id))) return;
    const offered = (id?: string) => this.langs.some((l) => l.id === id);
    const lang = this.opts.language ?? (offered(current?.lang) ? current!.lang : undefined);
    const last = current && !current.id ? undefined : lang ? history.latest(lang) : [...history.items].sort((a, b) => b.used - a.used).find((x) => offered(x.lang));
    if (last && (await this.openItem(last.id))) return;
    this.showNew(language(lang ?? this.lang.id), { input: this.opts.input ?? DEFAULT_INPUT, files: [] }, false);
  }

  /** Puts a program on screen, in place of the one there (which the caller has saved). */
  private showProgram(lang: Language, id: string, p: Program, files: DataFile[], how: Partial<Ide['entry']>) {
    if (this.host.running) this.stop();
    this.sessionFiles.set(this.entry.id, this.files.files);
    this.lang = lang;
    this.select.value = lang.id;
    this.clearRun();
    this.input.value = p.input;
    this.files.replace(files);
    this.fillEditor(lang, p.code, p.breakpoints);
    this.entry = { id, stored: false, fresh: false, shared: undefined, untouched: false, time: 0, changed: false, ...how, code: this.editor.code, input: this.input.value, breakpoints: this.editor.breakpoints.join(), filesChanged: false };
    const stored = this.entry.stored ? id : null;
    void this.store.then((s) => s.set(this.currentKey(), { id: stored, lang: lang.id }));
    this.renderHistory();
    this.historyOpts?.onOpen?.(stored);
    if (this.loaded) this.opts.onChange?.({ language: lang.id, code: this.editor.code });
  }

  private showNew(lang: Language, carry: { input: string; files: DataFile[] }, fresh: boolean) {
    this.showProgram(lang, ProgramHistory.newId(), { code: this.starter(lang), input: carry.input, files: [], breakpoints: [] }, carry.files, { fresh });
  }

  /** Opens a program from the history; false if it has gone (another tab may have dropped it). */
  private async openItem(id: string): Promise<boolean> {
    if (id === this.entry.id) return true;
    const item = this.history?.find(id);
    const p = item && this.langs.some((l) => l.id === item.lang) ? await this.history!.read(id) : undefined;
    if (!item || !p) {
      await this.history?.refresh();
      this.renderHistory();
      return false;
    }
    this.leave();
    this.showProgram(language(item.lang), id, p, this.sessionFiles.get(id) ?? asFiles(p.files), { stored: true, shared: item.shared, untouched: !!item.untouched, time: item.time });
    void this.history!.touch(id);
    return true;
  }

  /** Saves the program on screen before another takes its place. */
  private leave() {
    if (!this.loaded) return;
    this.filesPanel.saveOpen();
    void this.saveNow();
  }

  private async openShared(history: ProgramHistory, p: SharedProgram) {
    const again = history.items.find((x) => x.untouched && x.shared?.key === p.key && x.lang === p.language);
    const item = { id: again?.id ?? ProgramHistory.newId(), lang: p.language, time: Date.now(), shared: { key: p.key, what: p.what, original: true, link: p.link }, untouched: true };
    const program = asProgram(p);
    await history.saveShared(item, program);
    this.showProgram(language(p.language), item.id, program, asFiles(program.files), { ...item, stored: true });
  }

  private async newProgram() {
    await this.restored;
    if (!this.history) return;
    this.leave();
    this.showNew(this.lang, { input: this.opts.input ?? DEFAULT_INPUT, files: [] }, true);
    this.editor.focus();
  }

  /** The program last used in that language, or a first one, with the same Test Input and files. */
  private async switchInHistory(lang: Language) {
    this.filesPanel.saveOpen();
    const fresh = this.entry.fresh && !this.unsaved();
    const last = fresh ? undefined : this.history!.latest(lang.id);
    if (last && (await this.openItem(last.id))) return;
    this.leave();
    this.showNew(lang, { input: this.input.value, files: [...this.files.files] }, fresh);
  }

  private async deleteItem(id: string) {
    const item = this.history?.find(id);
    if (!item || !(await confirmDialog(this.root, 'Delete this program?', `${item.preview}\n\nThis cannot be undone.`, 'Delete'))) return;
    if (id === this.entry.id) {
      clearTimeout(this.saveTimer);
      this.saveTimer = 0;
      this.showNew(this.lang, { input: this.opts.input ?? DEFAULT_INPUT, files: [] }, true);
    }
    this.sessionFiles.delete(id);
    await this.history!.remove(id);
    this.renderHistory();
  }

  /**
   * Back to the program as it was shared: the current online version if it is hosted, or, when that
   * cannot be had, the one that was opened. It is fetched before asking, so that the question can say
   * what the answer will do, and so that nothing can be typed in between.
   */
  private async resetItem(id: string) {
    const history = this.history;
    const link = history?.find(id)?.shared?.link;
    const kept = await history?.readOriginal(id);
    if (!history || !kept) return;
    let program = kept;
    let offline = '';
    if (link && this.historyOpts?.refetch) {
      this.setStatus('Fetching the original…', 'busy');
      await this.historyOpts.refetch(link).then((p) => void (program = asProgram(p)), (e: Error) => void (offline = e.message));
      this.setStatus('', '');
    }
    await history.refresh();
    const item = history.find(id);
    if (!item?.shared || this.host.running) return this.renderHistory();
    const here = id === this.entry.id;
    const notes = [
      offline && `The online version could not be fetched (${offline.replace(/\.$/, '')}), so this goes back to the version you opened.`,
      program.code !== kept.code && 'The online version has changed since you opened it: you will get the new one.',
    ].filter(Boolean);
    const changed = here ? !this.entry.untouched || this.unsaved() : !item.untouched;
    if (changed && !(await confirmDialog(this.root, 'Reset to the original?', ['Your changes to this program will be lost. This cannot be undone.', ...notes].join('\n\n'), 'Reset'))) return;
    if (here) {
      clearTimeout(this.saveTimer);
      this.saveTimer = 0;
    } else this.leave();
    const next = { id, lang: item.lang, time: Date.now(), shared: item.shared, untouched: true };
    await history.saveShared(next, program);
    this.showProgram(language(item.lang), id, program, asFiles(program.files), { ...next, stored: true });
    this.sessionFiles.delete(id);
    this.setStatus(offline ? 'Reset to the version you opened' : 'Reset to the original', 'ok');
  }

  private async setKeep(n: number) {
    await this.history!.refresh();
    const over = this.history!.items.length - n;
    if (over <= 0 || (await confirmDialog(this.root, `Keep only the last ${n}?`, `The oldest ${over === 1 ? 'program' : `${over} programs`} will be deleted now. This cannot be undone.`, 'Delete'))) await this.history!.setKeep(n, this.entry.id);
    this.renderHistory();
  }

  private renderHistory() {
    if (this.history) this.historyPanel.render(this.history.items, this.entry.id, this.history.keep, this.entry.stored ? null : this.lang.id);
  }

  private showHistory(on: boolean) {
    this.historyPanel.el.hidden = !on;
    this.historyBtn.setAttribute('aria-expanded', String(on));
    void this.saveSetting(SETTINGS.historyPanel, on);
    if (on) void this.history?.refresh().then(() => this.renderHistory());
  }

  /** The program, input or kept files differ from what is stored. */
  private unsaved = () => this.editor.code !== this.entry.code || this.input.value !== this.entry.input || this.entry.filesChanged;

  /** Everything is read before the first await: another program may be on screen after it. */
  private async saveToHistory(ran: boolean) {
    const e = this.entry;
    const touched = this.unsaved();
    const breakpoints = this.editor.breakpoints;
    if (touched) {
      e.changed = true;
      e.untouched = false;
      e.fresh = false;
    }
    const up = touched || (ran && e.changed);
    if (!up && !(e.stored && breakpoints.join() !== e.breakpoints)) return;
    if (up) e.time = Date.now();
    if (ran) e.changed = false;
    const added = !e.stored;
    Object.assign(e, { stored: true, code: this.editor.code, input: this.input.value, breakpoints: breakpoints.join(), filesChanged: false });
    const lang = this.lang.id;
    if (added) {
      void this.store.then((s) => s.set(this.currentKey(), { id: e.id, lang }));
      this.historyOpts?.onOpen?.(e.id);
    }
    await this.history!.save({ id: e.id, lang, time: e.time, shared: e.shared, untouched: e.untouched }, { code: e.code, input: e.input, files: this.files.kept(), breakpoints });
    if (added || ran) this.renderHistory();
  }

  /** The page is being hidden, perhaps for good: save now. Shown again: another tab may have added a program. */
  private visibility = () => {
    if (document.hidden) {
      if (this.saveTimer) void this.saveNow();
    } else if (this.history && !this.historyPanel.el.hidden) void this.history.refresh().then(() => this.renderHistory());
  };

  /** The current language's suggestions (or none), and Jedi running only while Python wants it. */
  private applyCompletion() {
    this.editor.setCompletion(completionFor(this.lang.id, this.autocomplete, { jedi: this.jedi, compiler: (ask) => this.host.complete(familyOf(ask.lang), ask) }));
    if (!this.autocomplete || this.lang.id !== 'python') this.jedi.stop();
    else if (this.root.contains(document.activeElement) && document.activeElement?.closest('.mlide-editor')) this.jedi.startSoon();
  }

  /** The data files that are Python modules, so Jedi can follow `import helper`. */
  private sendModulesToJedi() {
    const modules: Record<string, string> = {};
    for (const f of this.files.files) {
      if (f.badge === 'deleted' || !f.name.endsWith('.py') || !isText(f.data)) continue;
      modules[f.name] = new TextDecoder().decode(f.data);
    }
    this.jedi.setFiles(modules);
  }

  private codeChanged() {
    this.scheduleSave();
    this.opts.onChange?.({ language: this.lang.id, code: this.editor.code });
  }

  /** A breakpoint was added, removed or moved: keep them, and setting one switches Trace on. */
  private breakpointsChanged(lines: number[]) {
    if (this.restoringBreakpoints) return;
    if (this.history) this.scheduleSave();
    else void this.store.then((s) => s.set(this.k.breakpoints(this.lang.id), lines));
    if (lines.length && this.lang.trace && this.opts.features?.trace !== false && !this.traceSwitch.input.checked) {
      this.traceSwitch.input.checked = true;
      void this.saveSetting(SETTINGS.trace, true);
      if (!this.running && !this.traceMode) this.setStatus('Trace switched on: the next run is replayed from the first breakpoint it reaches', 'ok');
    }
    if (this.traceMode) this.updateToolbar();
  }

  private scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.saveNow(), 600);
  }

  /** `ran`: because the program is being run. */
  private async saveNow(ran = false) {
    clearTimeout(this.saveTimer);
    this.saveTimer = 0;
    if (this.history) {
      if (this.loaded) await this.saveToHistory(ran);
      return;
    }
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
    void this.saveNow(true);
    this.output.clear();
    this.clearErrors();
    this.clearTrace();
    this.showTab('output');
    this.editor.clearDiagnostics();
    this.tkPane.reset();
    this.setRunning(true);
    const loading = this.loading.get(lang.family);
    this.setStatus(loading ?? 'Running…', 'busy');
    const wantTrace = lang.trace && this.traceSwitch.input.checked && this.opts.features?.trace !== false;
    const breakpoints = wantTrace ? this.editor.breakpoints : [];
    const started = performance.now();
    let recorded: TraceStore | null = null;
    const stdout: string[] = [];
    const outcome = await this.host.run(
      { lang: lang.id, code: this.editor.code, input: this.input.value, files: this.files.forRun(), trace: wantTrace, traceMaxSteps: this.traceMax, breakpoints, echo: this.echoSwitch.input.checked },
      {
        onMessage: (m) => {
          switch (m.type) {
            case 'out':
              stdout.push(m.s);
              this.output.append(m.type, m.s);
              break;
            case 'err':
              this.output.append(m.type, m.s);
              this.errors.append('err', m.s);
              break;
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
            case 'trace-part':
              (recorded ??= new TraceStore()).append(m.steps);
              break;
            case 'trace-end':
              (recorded ??= new TraceStore()).finish(m);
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
    if (!outcome.ended && outcome.error) {
      this.output.append('err', `\n${outcome.error}\n`);
      this.errors.append('err', `${outcome.error}\n`);
    }
    const ending = describeEnding(outcome, secs, this.opts.timeLimitMs ?? 0);
    // The output pane says for itself that it was cut off at the limit.
    if (outcome.ended !== 'limit') this.output.append('info', `${this.output.text().endsWith('\n') || !this.output.text() ? '' : '\n'}[${ending.full}]\n`);
    // The Errors tab appears for anything the run reported as an error, and keeps all of it
    // whichever trace step is on screen, until the next run.
    const hasErrors = ending.error || !!this.errors.text();
    if (hasErrors) {
      if (!ending.ok) this.errors.append('info', `${this.errors.text().endsWith('\n') || !this.errors.text() ? '' : '\n'}[${ending.full}]\n`);
      this.errTab.hidden = false;
    }
    this.setStatus(ending.text, ending.ok ? 'ok' : 'error', hasErrors);
    this.endNote = ending.ok ? '' : ending.text;
    this.setRunning(false);
    const traceRec = recorded as TraceStore | null;
    if (traceRec && traceRec.length) this.enterTrace(traceRec, breakpoints);
    else if (wantTrace && breakpoints.length && !outcome.ended && outcome.reason?.kind !== 'compile')
      this.output.append('info', `[No breakpoint was reached (line${breakpoints.length === 1 ? '' : 's'} ${breakpoints.join(', ')}), so nothing was recorded.]\n`);
    const result: RunResult = { language: lang.id, exitCode: outcome.exitCode, ended: outcome.ended, reason: outcome.reason, summary: ending.text, output: this.output.text(), stdout: stdout.join(''), ms };
    this.opts.onRunComplete?.(result);
    return result;
  }

  private stop() {
    if (this.host.running) this.host.stop();
  }

  // ── Post-Run Trace Mode ──

  private enterTrace(store: TraceStore, breakpoints: number[]) {
    const start = breakpoints.length ? (firstBreakpoint(store, new Set(breakpoints)) ?? 0) : 0;
    this.traceMode = true;
    this.root.classList.add('mlide-trace-mode');
    this.editor.setReadOnly(true);
    this.traceTab.hidden = false;
    this.trace.set(store, start);
    this.showTab('trace');
    this.toolbar.show();
    this.updateToolbar();
  }

  /** Back to editing: no trace, no highlighted line, the whole output. */
  private exitTrace() {
    const was = this.traceMode;
    this.clearTrace();
    this.showTab('output');
    if (was) this.editor.focus();
  }

  private traceMove(how: Move) {
    const s = this.trace.steps;
    if (!s) return;
    const to = move(s, this.trace.index, how, new Set(this.editor.breakpoints));
    if (to !== null) this.trace.go(to);
  }

  private updateToolbar() {
    const s = this.trace.steps;
    if (!this.traceMode || !s) return;
    const i = this.trace.index;
    const bps = new Set(this.editor.breakpoints);
    const notes: string[] = [];
    if (s.skipped && i === 0) notes.push(`Recording began at the first breakpoint, after ${s.skipped.toLocaleString()} earlier steps.`);
    if (i === s.length - 1) {
      if (s.limit === 'steps') notes.push(`Recording stopped at its limit of ${s.length.toLocaleString()} steps.`);
      else if (s.limit === 'bytes') notes.push('Recording stopped here: the trace reached its 64 MB limit.');
      if (this.endNote) notes.push(`The run ended here: ${this.endNote}.`);
    }
    const warn = i === s.length - 1 && (!!this.endNote || !!s.limit);
    this.toolbar.update(this.trace.label(), (how) => move(s, i, how, bps) !== null, notes.join(' '), warn);
  }

  /** Debugger keys while a trace is shown: F10 over, F11 into, Shift+F11 out, F8 continue (Alt: backwards), Esc exits. */
  private traceKeys = (e: KeyboardEvent) => {
    if (!this.traceMode) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && (t as HTMLInputElement).type !== 'range' && (t as HTMLInputElement).type !== 'checkbox'))) return;
    let how: Move | null = null;
    if (e.key === 'F10') how = e.altKey ? 'back-over' : 'over';
    else if (e.key === 'F11') how = e.shiftKey ? (e.altKey ? 'back-out' : 'out') : e.altKey ? 'back-into' : 'into';
    else if (e.key === 'F8') how = e.altKey ? 'back-continue' : 'continue';
    else if (e.key === 'Escape' && !e.defaultPrevented && !this.root.querySelector('dialog[open]')) {
      e.preventDefault();
      this.exitTrace();
      return;
    }
    if (!how) return;
    e.preventDefault();
    e.stopPropagation();
    this.traceMove(how);
  };

  private setRunning(on: boolean) {
    this.runBtn.disabled = on;
    this.stopBtn.disabled = !on;
    this.select.disabled = on;
    this.filesPanel.setLocked(on);
    this.historyPanel.setLocked(on);
    this.newBtn.disabled = on;
    this.root.classList.toggle('mlide-running', on);
  }

  /** The status line; `seeErrors` adds a "(see errors)" link that is never cut off. */
  private setStatus(text: string, kind: '' | 'busy' | 'ok' | 'error', seeErrors = false) {
    this.statusText = text;
    const more = seeErrors
      ? h('button', { class: 'mlide-link mlide-status-more', title: 'Show the Errors tab', onclick: () => this.showTab('errors') }, '(see errors)')
      : null;
    this.status.replaceChildren(h('span', { class: 'mlide-status-text', title: text }, text), ...(more ? [' ', more] : []));
    this.status.className = `mlide-status${kind ? ` mlide-status-${kind}` : ''}`;
  }

  private clearErrors() {
    this.errors.clear();
    this.errTab.hidden = true;
    if (this.tab === 'errors') this.showTab('output');
  }

  // ── panels ──

  private showFiles(on: boolean) {
    this.filesPanel.el.hidden = !on;
    this.root.classList.toggle('mlide-with-files', on);
    void this.saveSetting(SETTINGS.filesPanel, on);
  }

  private showTab(tab: 'output' | 'trace' | 'errors') {
    if (tab === 'trace' && !this.trace.hasSteps) tab = 'output';
    if (tab === 'errors' && this.errTab.hidden) tab = 'output';
    this.tab = tab;
    const tabs: [HTMLButtonElement, boolean][] = [[this.outTab, tab === 'output'], [this.traceTab, tab === 'trace'], [this.errTab, tab === 'errors']];
    for (const [btn, on] of tabs) {
      btn.classList.toggle('mlide-tab-on', on);
      btn.setAttribute('aria-selected', String(on));
    }
    const trace = tab === 'trace';
    this.trace.el.hidden = !trace;
    this.errors.el.hidden = tab !== 'errors';
    this.layoutTrace();
    if (trace) this.trace.refresh();
  }

  /**
   * Beside a trace, the output as it stood at that step: the trace has the whole width until the
   * step that first prints, then the output column comes out from the right.
   */
  private layoutTrace() {
    const trace = this.tab === 'trace' && this.trace.hasSteps;
    const steps = this.trace.steps;
    const beside = trace && !!steps && steps.raw(this.trace.index).out > 0;
    const wasHidden = this.output.el.hidden;
    this.output.el.hidden = this.tab === 'errors' || (trace && !beside);
    if (wasHidden && !this.output.el.hidden) this.output.el.scrollTop = this.output.el.scrollHeight;
    this.outSplit.hidden = !beside;
    this.outBody.classList.toggle('mlide-out-body-trace', beside);
  }

  /** The output column's share of the width beside a trace. */
  private setOutputShare(share: number) {
    const f = Math.min(0.75, Math.max(0.15, share));
    this.outBody.style.setProperty('--mlide-out-w', `${(f * 100).toFixed(1)}%`);
    return f;
  }

  private makeOutputSplitter() {
    const handle = this.outSplit;
    const shareAt = (clientX: number) => {
      const box = this.outBody.getBoundingClientRect();
      return box.width ? (box.right - clientX) / box.width : 0.36;
    };
    const move = (e: PointerEvent) => this.setOutputShare(shareAt(e.clientX));
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      handle.addEventListener('pointermove', move);
      handle.addEventListener(
        'pointerup',
        (u) => {
          handle.removeEventListener('pointermove', move);
          void this.saveSetting(SETTINGS.traceOutput, this.setOutputShare(shareAt(u.clientX)));
        },
        { once: true },
      );
    });
    handle.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      const out = this.output.el.getBoundingClientRect().width;
      const box = this.outBody.getBoundingClientRect().width || 1;
      void this.saveSetting(SETTINGS.traceOutput, this.setOutputShare((out + (e.key === 'ArrowLeft' ? 24 : -24)) / box));
    });
  }

  private clearTrace() {
    this.trace.clear();
    this.traceTab.hidden = true;
    this.traceMode = false;
    this.endNote = '';
    this.root.classList.remove('mlide-trace-mode');
    this.toolbar.hide();
    this.editor.setReadOnly(false);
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
    document.removeEventListener('visibilitychange', this.visibility);
    this.toolbar.destroy();
    this.host.dispose();
    this.jedi.stop();
    this.trace.destroy();
    this.tkPane.destroy();
    this.editor.destroy();
    this.root.remove();
  }
}

const asProgram = (p: SharedProgram): Program => ({ code: p.code, input: p.input ?? '', files: p.files ?? [], breakpoints: [] });
const asFiles = (kept: KeptFile[]): DataFile[] => kept.map((f) => ({ name: f.name, data: f.data, keep: true, badge: null }));

/** A line drawing for a button, from one SVG path. */
function icon(path: string): SVGElement {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '18', height: '18', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  svg.append(document.createElementNS(NS, 'path'));
  svg.firstElementChild!.setAttribute('d', path);
  return svg;
}

function flash(btn: HTMLButtonElement, text: string) {
  const old = btn.textContent;
  btn.textContent = text;
  setTimeout(() => (btn.textContent = old), 1200);
}
