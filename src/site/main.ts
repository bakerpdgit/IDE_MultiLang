/**
 * The standalone MultiCoder site: a header, the IDE filling the page, and a theme switch. A share
 * link (share/links.ts) opens its program instead of the visitor's own; `?embed` leaves the header out.
 */
import './site.css';
import './share/share.css';
import { mountIDE, type IdeHandle } from '../ide';
import { h } from '../ide/dom';
import { autocompleteOn, header, initTheme, onAutocomplete, onTraceSteps, traceSteps } from './chrome';
import { readLink } from './share/links';
import { failedBar, openShared, sharedBar, type Opened } from './share/open';

const site = new URL('./', location.href).href;
const embed = new URLSearchParams(location.search).has('embed');
let ide: IdeHandle;

const holder = document.createElement('main');
holder.className = 'site-ide';
const theme = initTheme((t) => ide?.setTheme(t));
const share = h('button', { class: 'site-share', title: 'Share this program with a link, embed code, GitHub or Google Drive' }, 'Share');
share.addEventListener('click', () => {
  if (ide) void import('./share/dialog').then((m) => m.openShareDialog(ide, site));
});
if (!embed) document.body.append(header('ide', share));
document.body.append(holder);

function mount(problemId: string, opened?: Opened) {
  ide = mountIDE(holder, {
    problemId,
    theme,
    traceMaxSteps: traceSteps(),
    autocomplete: autocompleteOn(),
    ...(opened ? { language: opened.program.lang, starterCode: { [opened.program.lang]: opened.program.code } } : {}),
  });
  onTraceSteps((n) => ide.setTraceMaxSteps(n));
  onAutocomplete((on) => ide.setAutocomplete(on));
  // For the end-to-end tests and the curious: the same handle an embedding page gets.
  (window as unknown as { multicoder: IdeHandle }).multicoder = ide;
}

const own = embed ? 'embed' : 'solo';
const link = readLink(location.search, location.hash);
if (!link) mount(own);
else {
  holder.append(h('p', { class: 'shared-loading', role: 'status' }, 'Opening the shared program…'));
  openShared(link, site).then(
    (o) => {
      holder.before(sharedBar(o, () => ide, document.body, embed));
      mount(o.problemId, o);
    },
    (e: Error) => {
      holder.before(failedBar(e.message, embed));
      mount(own);
    },
  );
}

// A link pasted into a tab that already shows the site changes only the fragment: no page load.
addEventListener('hashchange', () => {
  if (!readLink(location.search, location.hash)) return;
  ide?.destroy(); // saves what is in the editor
  setTimeout(() => location.reload(), 150);
});
