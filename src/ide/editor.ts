/**
 * The code editor: CodeMirror 6 with its standard setup (line numbers, history, bracket closing,
 * search, folding), the chosen language and its suggestions (complete/index.ts), error markers from the last run, the
 * highlighted line while a trace is being replayed, and breakpoints: a gutter left of the line
 * numbers, toggled by clicking it or a line number, or with F9. Breakpoints move with edits.
 */
import { basicSetup } from 'codemirror';
import { acceptCompletion, completionStatus, insertCompletionText, pickedCompletion, selectedCompletion } from '@codemirror/autocomplete';
import { Compartment, EditorState, Prec, RangeSet, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, gutter, keymap, lineNumbers, type DecorationSet } from '@codemirror/view';
import { indentWithTab } from '@codemirror/commands';
import { HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language';
import { lintGutter, setDiagnostics, type Diagnostic as CmDiagnostic } from '@codemirror/lint';
import { tags as t } from '@lezer/highlight';
import type { Diagnostic } from './runner/protocol';
import type { Language } from './languages';

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier], color: 'var(--mlide-tok-keyword)' },
  { tag: [t.string, t.special(t.string), t.character], color: 'var(--mlide-tok-string)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--mlide-tok-number)' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--mlide-tok-comment)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))], color: 'var(--mlide-tok-function)' },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)], color: 'var(--mlide-tok-type)' },
  { tag: [t.definition(t.variableName)], color: 'var(--mlide-tok-def)' },
  { tag: [t.propertyName], color: 'var(--mlide-tok-property)' },
  { tag: [t.meta, t.processingInstruction, t.annotation], color: 'var(--mlide-tok-meta)' },
  { tag: [t.operator, t.punctuation, t.bracket], color: 'var(--mlide-tok-punct)' },
  { tag: t.invalid, color: 'var(--mlide-error)' },
]);

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--mlide-code-size, 14px)', backgroundColor: 'var(--mlide-editor-bg)', color: 'var(--mlide-text)' },
  '.cm-scroller': { fontFamily: 'var(--mlide-mono)', lineHeight: '1.5', fontVariantLigatures: 'none' },
  '.cm-content': { caretColor: 'var(--mlide-accent)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--mlide-accent)' },
  '.cm-gutters': { backgroundColor: 'var(--mlide-gutter-bg)', color: 'var(--mlide-muted)', borderRight: '1px solid var(--mlide-border)' },
  '.cm-activeLine': { backgroundColor: 'var(--mlide-active-line)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--mlide-active-line)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'var(--mlide-selection) !important' },
  '.cm-tooltip': { backgroundColor: 'var(--mlide-panel)', color: 'var(--mlide-text)', border: '1px solid var(--mlide-border)' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--mlide-accent)', color: 'var(--mlide-on-accent)' },
  '.cm-tooltip.cm-completionInfo': { maxWidth: '420px', padding: '6px 8px' },
  '.cm-jedi-sig': { fontFamily: 'var(--mlide-mono)', fontSize: '0.92em', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  '.cm-jedi-doc': { marginTop: '4px', color: 'var(--mlide-muted)', whiteSpace: 'pre-wrap' },
  '.cm-jedi-sig + .cm-jedi-doc': { borderTop: '1px solid var(--mlide-border)', paddingTop: '4px' },
  '.cm-panels': { backgroundColor: 'var(--mlide-panel)', color: 'var(--mlide-text)' },
  '.cm-traceline': { backgroundColor: 'var(--mlide-trace-line)', boxShadow: 'inset 3px 0 0 var(--mlide-accent)' },
  '.cm-traceline-done': { backgroundColor: 'var(--mlide-trace-done)' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--mlide-panel)', border: '1px solid var(--mlide-border)', color: 'var(--mlide-muted)' },
  '.cm-bp-gutter': { width: '16px', cursor: 'pointer' },
  '.cm-bp-gutter .cm-gutterElement': { display: 'flex', alignItems: 'center', justifyContent: 'center' },
  '.cm-lineNumbers .cm-gutterElement': { cursor: 'pointer' },
  '.cm-bp-dot': { width: '10px', height: '10px', borderRadius: '50%', backgroundColor: 'var(--mlide-breakpoint)', boxShadow: '0 0 0 1px var(--mlide-editor-bg)' },
  '.cm-bp-gutter .cm-gutterElement:hover .cm-bp-ghost': { width: '10px', height: '10px', borderRadius: '50%', backgroundColor: 'var(--mlide-breakpoint)', opacity: '0.3' },
});

// ── Breakpoints ──
class BreakpointMarker extends GutterMarker {
  override toDOM() {
    const dot = document.createElement('span');
    dot.className = 'cm-bp-dot';
    dot.title = 'Breakpoint (click to remove)';
    return dot;
  }
}
const breakpointMarker = new BreakpointMarker();
class GhostMarker extends GutterMarker {
  override toDOM() {
    const dot = document.createElement('span');
    dot.className = 'cm-bp-ghost';
    return dot;
  }
}
const ghostMarker = new GhostMarker();

/** Toggle the breakpoint on the line starting at `pos`, or replace them all with these lines. */
const breakpointEffect = StateEffect.define<{ toggle: number } | { lines: number[] }>({
  map: (v, mapping) => ('toggle' in v ? { toggle: mapping.mapPos(v.toggle) } : v),
});

const breakpointField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(breakpointEffect)) continue;
      const doc = tr.state.doc;
      if ('lines' in e.value) {
        const starts = [...new Set(e.value.lines.filter((n) => n >= 1 && n <= doc.lines))].sort((a, b) => a - b).map((n) => doc.line(n).from);
        set = RangeSet.of(starts.map((p) => breakpointMarker.range(p)));
        continue;
      }
      const from = doc.lineAt(e.value.toggle).from;
      let on = false;
      set.between(from, from, () => {
        on = true;
      });
      set = on ? set.update({ filter: (f) => f !== from }) : set.update({ add: [breakpointMarker.range(from)], sort: true });
    }
    return set;
  },
});

/** The line numbers with a breakpoint, each once (two collapse onto one line when a line is deleted). */
function breakpointLines(state: EditorState): number[] {
  const lines = new Set<number>();
  const iter = state.field(breakpointField).iter();
  for (; iter.value; iter.next()) lines.add(state.doc.lineAt(iter.from).number);
  return [...lines].sort((a, b) => a - b);
}

function toggleBreakpointAt(view: EditorView, pos: number): boolean {
  view.dispatch({ effects: breakpointEffect.of({ toggle: view.state.doc.lineAt(pos).from }) });
  return true;
}

const breakpointGutter = [
  breakpointField,
  gutter({
    class: 'cm-bp-gutter',
    markers: (v) => v.state.field(breakpointField),
    lineMarker: (view, line) => {
      let on = false;
      view.state.field(breakpointField).between(line.from, line.from, () => {
        on = true;
      });
      return on ? null : ghostMarker;
    },
    initialSpacer: () => ghostMarker,
    domEventHandlers: {
      mousedown: (view, line) => toggleBreakpointAt(view, line.from),
    },
  }),
  // Clicking a line number toggles that line's breakpoint too (the config merges with basicSetup's).
  lineNumbers({ domEventHandlers: { mousedown: (view, line) => toggleBreakpointAt(view, line.from) } }),
];

const setTraceLine = StateEffect.define<{ line: number; next?: number } | null>();
const traceLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setTraceLine)) continue;
      if (!e.value) return Decoration.none;
      const doc = tr.state.doc;
      const marks = [];
      const at = (n: number) => doc.line(Math.min(Math.max(1, n), doc.lines)).from;
      marks.push(Decoration.line({ class: 'cm-traceline' }).range(at(e.value.line)));
      deco = Decoration.set(marks);
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/**
 * Tab while the completion menu is open: complete the word and nothing more. Enter (the standard
 * keymap) still applies the whole completion, so `for` + Enter gives the `for name in collection:`
 * template while `for` + Tab gives `for`, and `ran` + Tab gives `range`. Without this Tab
 * indented the line under the open menu. A template is a completion whose `apply` is a function;
 * its word is its label, put in place of the word before the cursor.
 */
function completeWordOnly(view: EditorView): boolean {
  if (completionStatus(view.state) !== 'active') return false;
  const c = selectedCompletion(view.state);
  if (!c) return false;
  if (typeof c.apply !== 'function') return acceptCompletion(view);
  const head = view.state.selection.main.head;
  const line = view.state.doc.lineAt(head);
  const typed = /[\w$]*$/.exec(line.text.slice(0, head - line.from))![0];
  view.dispatch({
    ...insertCompletionText(view.state, c.label, head - typed.length, head),
    annotations: pickedCompletion.of(c),
    userEvent: 'input.complete',
  });
  return true;
}

export class CodeEditor {
  readonly view: EditorView;
  private setup = new Compartment();
  private lang = new Compartment();
  private indent = new Compartment();
  private readOnly = new Compartment();
  private complete = new Compartment();
  onChange: () => void = () => {};
  /** Breakpoints were added, removed or moved by an edit. */
  onBreakpoints: (lines: number[]) => void = () => {};
  private lastBreakpoints = '';

  constructor(parent: HTMLElement, opts: { onRun: () => void; onStop: () => void; extra?: Extension[] }) {
    this.view = new EditorView({
      parent,
      state: EditorState.create({
        doc: '',
        extensions: [
          // Ahead of the snippet keymap's Tab, so a word can be completed inside a template's field.
          Prec.highest(keymap.of([{ key: 'Tab', run: completeWordOnly }])),
          breakpointGutter,
          this.setup.of(basicSetup),
          keymap.of([
            { key: 'Mod-Enter', run: () => (opts.onRun(), true) },
            { key: 'F5', run: () => (opts.onRun(), true), preventDefault: true },
            { key: 'Shift-F5', run: () => (opts.onStop(), true), preventDefault: true },
            { key: 'F9', run: (v) => toggleBreakpointAt(v, v.state.selection.main.head), preventDefault: true },
            indentWithTab,
          ]),
          this.lang.of([]),
          this.indent.of(indentUnit.of('    ')),
          this.readOnly.of([]),
          this.complete.of([]),
          syntaxHighlighting(highlight),
          lintGutter(),
          traceLineField,
          theme,
          EditorView.contentAttributes.of({ 'aria-label': 'Code editor' }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) this.onChange();
            const bps = breakpointLines(u.state);
            const key = bps.join(',');
            if (key !== this.lastBreakpoints) {
              this.lastBreakpoints = key;
              this.onBreakpoints(bps);
            }
          }),
          ...(opts.extra ?? []),
        ],
      }),
    });
  }

  get code(): string {
    return this.view.state.doc.toString();
  }

  set code(text: string) {
    this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: text }, effects: [setTraceLine.of(null), breakpointEffect.of({ lines: [] })] });
    this.view.dispatch(setDiagnostics(this.view.state, []));
  }

  /** Another program's code: undo must not bring back the one that was here. */
  open(text: string): void {
    this.code = text;
    // Taking the undo history out and putting it back is what empties it.
    this.view.dispatch({ effects: this.setup.reconfigure([]) });
    this.view.dispatch({ effects: this.setup.reconfigure(basicSetup) });
  }

  /** Lines with a breakpoint, in order. */
  get breakpoints(): number[] {
    return breakpointLines(this.view.state);
  }

  /** Replace the breakpoints (lines past the end are dropped). */
  setBreakpoints(lines: number[]): void {
    this.view.dispatch({ effects: breakpointEffect.of({ lines }) });
  }

  setLanguage(lang: Language): void {
    this.view.dispatch({ effects: [this.lang.reconfigure(lang.editor()), this.indent.reconfigure(indentUnit.of(lang.indent))] });
  }

  /** The completion extension (complete/index.ts `completionFor`): the language's suggestions, or none. */
  setCompletion(ext: Extension): void {
    this.view.dispatch({ effects: this.complete.reconfigure(ext) });
  }

  setReadOnly(on: boolean): void {
    this.view.dispatch({ effects: this.readOnly.reconfigure(on ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []) });
  }

  showDiagnostics(items: Diagnostic[]): void {
    const doc = this.view.state.doc;
    const diags: CmDiagnostic[] = [];
    for (const d of items) {
      if (d.line < 1 || d.line > doc.lines) continue;
      const line = doc.line(d.line);
      let from = line.from + Math.max(0, (d.col ?? 1) - 1);
      if (from > line.to) from = line.from;
      let to = line.to;
      if (d.endLine && d.endLine >= d.line && d.endLine <= doc.lines) to = Math.max(from, doc.line(d.endLine).from + Math.max(0, (d.endCol ?? 1) - 1));
      if (to <= from) to = line.to > from ? line.to : from;
      if (d.col === undefined) from = line.from + (line.text.length - line.text.trimStart().length);
      diags.push({ from, to: Math.max(from, to), severity: d.severity, message: d.message });
    }
    this.view.dispatch(setDiagnostics(this.view.state, diags));
  }

  clearDiagnostics(): void {
    this.view.dispatch(setDiagnostics(this.view.state, []));
  }

  /** Highlight a line while a trace is replayed (null to clear). */
  traceLine(line: number | null): void {
    const effects: StateEffect<unknown>[] = [setTraceLine.of(line ? { line } : null)];
    if (line) {
      const doc = this.view.state.doc;
      const pos = doc.line(Math.min(Math.max(1, line), doc.lines)).from;
      effects.push(EditorView.scrollIntoView(pos, { y: 'nearest' }));
    }
    this.view.dispatch({ effects });
  }

  focus(): void {
    this.view.focus();
  }

  destroy(): void {
    this.view.destroy();
  }
}
