/**
 * The code editor: CodeMirror 6 with its standard setup (line numbers, history, bracket closing,
 * autocomplete, search, folding), the chosen language, error markers from the last run, and the
 * highlighted line while a trace is being replayed.
 */
import { basicSetup } from 'codemirror';
import { acceptCompletion, completionStatus, insertCompletionText, pickedCompletion, selectedCompletion } from '@codemirror/autocomplete';
import { Compartment, EditorState, Prec, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, keymap, type DecorationSet } from '@codemirror/view';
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
  '.cm-panels': { backgroundColor: 'var(--mlide-panel)', color: 'var(--mlide-text)' },
  '.cm-traceline': { backgroundColor: 'var(--mlide-trace-line)', boxShadow: 'inset 3px 0 0 var(--mlide-accent)' },
  '.cm-traceline-done': { backgroundColor: 'var(--mlide-trace-done)' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--mlide-panel)', border: '1px solid var(--mlide-border)', color: 'var(--mlide-muted)' },
});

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
  private lang = new Compartment();
  private indent = new Compartment();
  private readOnly = new Compartment();
  onChange: () => void = () => {};

  constructor(parent: HTMLElement, opts: { onRun: () => void; onStop: () => void; extra?: Extension[] }) {
    this.view = new EditorView({
      parent,
      state: EditorState.create({
        doc: '',
        extensions: [
          // Ahead of the snippet keymap's Tab, so a word can be completed inside a template's field.
          Prec.highest(keymap.of([{ key: 'Tab', run: completeWordOnly }])),
          basicSetup,
          keymap.of([
            { key: 'Mod-Enter', run: () => (opts.onRun(), true) },
            { key: 'F5', run: () => (opts.onRun(), true), preventDefault: true },
            { key: 'Shift-F5', run: () => (opts.onStop(), true), preventDefault: true },
            indentWithTab,
          ]),
          this.lang.of([]),
          this.indent.of(indentUnit.of('    ')),
          this.readOnly.of([]),
          syntaxHighlighting(highlight),
          lintGutter(),
          traceLineField,
          theme,
          EditorView.contentAttributes.of({ 'aria-label': 'Code editor' }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) this.onChange();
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
    this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: text }, effects: setTraceLine.of(null) });
    this.view.dispatch(setDiagnostics(this.view.state, []));
  }

  setLanguage(lang: Language): void {
    this.view.dispatch({ effects: [this.lang.reconfigure(lang.editor()), this.indent.reconfigure(indentUnit.of(lang.indent))] });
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
