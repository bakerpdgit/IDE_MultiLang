/**
 * The site's header: its light / dark switch and its ⚙ Settings menu (shared by the IDE page and the
 * Help page). Both are kept in localStorage.
 */
import { h } from '../ide/dom';

type Theme = 'light' | 'dark';
const KEY = 'multicoder-theme';

export function initTheme(onChange?: (t: Theme) => void): Theme {
  const saved = localStorage.getItem(KEY);
  const t: Theme = saved === 'dark' || saved === 'light' ? saved : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
  listeners.push((x) => onChange?.(x));
  return t;
}

const listeners: ((t: Theme) => void)[] = [];

function setTheme(t: Theme) {
  localStorage.setItem(KEY, t);
  document.documentElement.dataset.theme = t;
  for (const l of listeners) l(t);
}

const STEPS_KEY = 'multicoder-trace-steps';
/** The choices offered for how many steps a trace records. */
export const TRACE_STEP_CHOICES = [5_000, 20_000, 50_000] as const;

/** The trace step setting, as saved (5,000 when nothing is). */
export function traceSteps(): number {
  const n = Number(localStorage.getItem(STEPS_KEY));
  return (TRACE_STEP_CHOICES as readonly number[]).includes(n) ? n : TRACE_STEP_CHOICES[0];
}

const stepListeners: ((n: number) => void)[] = [];
/** Be told when the trace step setting changes. */
export function onTraceSteps(fn: (n: number) => void): void {
  stepListeners.push(fn);
}

const AUTOCOMPLETE_KEY = 'multicoder-autocomplete';

/** Whether suggestions are on, as saved (on when nothing is). */
export function autocompleteOn(): boolean {
  return localStorage.getItem(AUTOCOMPLETE_KEY) !== 'off';
}

const autocompleteListeners: ((on: boolean) => void)[] = [];
/** Be told when the autocomplete setting changes. */
export function onAutocomplete(fn: (on: boolean) => void): void {
  autocompleteListeners.push(fn);
}

function settingsMenu(): HTMLElement {
  const select = h('select', { id: 'site-trace-steps' }, ...TRACE_STEP_CHOICES.map((n) => h('option', { value: String(n) }, `${n.toLocaleString()} steps`)));
  select.value = String(traceSteps());
  select.addEventListener('change', () => {
    localStorage.setItem(STEPS_KEY, select.value);
    for (const l of stepListeners) l(Number(select.value));
  });
  const complete = h('input', { type: 'checkbox', id: 'site-autocomplete' });
  complete.checked = autocompleteOn();
  complete.addEventListener('change', () => {
    localStorage.setItem(AUTOCOMPLETE_KEY, complete.checked ? 'on' : 'off');
    for (const l of autocompleteListeners) l(complete.checked);
  });
  const panel = h('div', { class: 'site-settings-panel', role: 'dialog', 'aria-label': 'Settings', hidden: true },
    h('div', { class: 'site-settings-title' }, 'Settings'),
    h('label', { class: 'site-settings-row', for: 'site-trace-steps' }, h('span', {}, 'Trace records up to'), select),
    h('p', { class: 'site-settings-hint' }, 'More steps reach further into a long program, but take longer and use more memory. A trace also stops at 64 MB.'),
    h('label', { class: 'site-settings-row', for: 'site-autocomplete' }, h('span', {}, 'Suggestions as you type'), complete),
    h('p', { class: 'site-settings-hint' }, 'Python asks Jedi what a name can be; the other languages suggest keywords, templates and names already in the program.'),
  );
  const btn = h('button', { class: 'site-theme site-settings-btn', title: 'Settings', 'aria-label': 'Settings', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }, '⚙');
  const show = (on: boolean) => {
    panel.hidden = !on;
    btn.setAttribute('aria-expanded', String(on));
    if (on) select.focus();
  };
  btn.addEventListener('click', () => show(panel.hidden === true));
  document.addEventListener('pointerdown', (e) => {
    if (!panel.hidden && !wrap.contains(e.target as Node)) show(false);
  });
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      show(false);
      btn.focus();
    }
  });
  const wrap = h('div', { class: 'site-settings' }, btn, panel);
  return wrap;
}

/** `action` is a button for the page itself (the editor's Share), put before the links. */
export function header(page: 'ide' | 'help', action?: HTMLElement): HTMLElement {
  const themeBtn = h('button', { class: 'site-theme', title: 'Switch between light and dark', 'aria-label': 'Switch between light and dark' });
  const label = () => (themeBtn.textContent = document.documentElement.dataset.theme === 'dark' ? '☀' : '☾');
  label();
  themeBtn.addEventListener('click', () => {
    setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    label();
  });
  return h(
    'header',
    { class: 'site-header' },
    h('a', { class: 'site-brand', href: './' },
      h('span', { class: 'site-logo', 'aria-hidden': 'true' }, '</>'),
      h('span', {}, 'Multi', h('b', {}, 'Coder')),
    ),
    h('span', { class: 'site-tagline' }, 'Python · JavaScript · Java · C++ · C# · VB, running in your browser'),
    h('nav', { class: 'site-nav' },
      action,
      h('a', { href: './', 'aria-current': page === 'ide' ? 'page' : null }, 'Editor'),
      h('a', { href: './help.html', 'aria-current': page === 'help' ? 'page' : null }, 'Help & embedding'),
      settingsMenu(),
      themeBtn,
    ),
  );
}
