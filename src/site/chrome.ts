/** The site's header and its light / dark switch (shared by the IDE page and the Help page). */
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

export function header(page: 'ide' | 'help'): HTMLElement {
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
      h('a', { href: './', 'aria-current': page === 'ide' ? 'page' : null }, 'Editor'),
      h('a', { href: './help.html', 'aria-current': page === 'help' ? 'page' : null }, 'Help & embedding'),
      themeBtn,
    ),
  );
}
