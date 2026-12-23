/**
 * The standalone MultiCoder site: a header, the IDE filling the page, and a theme switch. A share
 * link (share/links.ts) adds its program to the history; `?embed` leaves the header and history out.
 */
import './site.css';
import './share/share.css';
import { mountIDE, type IdeHandle, type IdeOptions } from '../ide';
import { h } from '../ide/dom';
import { autocompleteOn, header, initTheme, onAutocomplete, onTraceSteps, traceSteps } from './chrome';
import { readLink } from './share/links';
import { failedBar, openShared, sharedBar, sharedProgram } from './share/open';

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

function mount(options: IdeOptions) {
  ide = mountIDE(holder, { theme, traceMaxSteps: traceSteps(), autocomplete: autocompleteOn(), ...options });
  onTraceSteps((n) => ide.setTraceMaxSteps(n));
  onAutocomplete((on) => ide.setAutocomplete(on));
  // For the end-to-end tests and the curious: the same handle an embedding page gets.
  (window as unknown as { multicoder: IdeHandle }).multicoder = ide;
}

const link = readLink(location.search, location.hash);
if (embed) mountEmbedded();
else mountWithHistory();

/** In an iframe: the one program, and no history. */
function mountEmbedded() {
  if (!link) return mount({ problemId: 'embed' });
  holder.append(h('p', { class: 'shared-loading', role: 'status' }, 'Opening the shared program…'));
  openShared(link, site).then(
    (o) => {
      holder.before(sharedBar(o, () => ide, document.body));
      mount({ problemId: o.problemId, language: o.program.lang, starterCode: { [o.program.lang]: o.program.code } });
    },
    (e: Error) => {
      holder.before(failedBar(e.message, true));
      mount({ problemId: 'embed' });
    },
  );
}

/**
 * The site itself: a share link adds its program to the history. The page's `history.state` then
 * says which entry that was, so reloading returns to it, changes and all, while following the link
 * again (a new page, with no state) adds a fresh copy. Moving to another program drops the link
 * from the address, or a reload would come back to it.
 */
function mountWithHistory() {
  const at: unknown = (window.history.state as { program?: unknown } | null)?.program;
  let failed: HTMLElement | null = null;
  let here: string | null | undefined;
  mount({
    problemId: 'solo',
    history: {
      openId: link && typeof at === 'string' ? at : undefined,
      shared: link
        ? () =>
            sharedProgram(link, site).then((p) => (link.kind === 'hosted' ? { ...p, link: location.search + location.hash } : p)).catch((e: Error) => {
              holder.before((failed = failedBar(e.message, false)));
              throw e;
            })
        : undefined,
      refetch: (l) => sharedProgram(readLink(new URL(l, site).search, new URL(l, site).hash)!, site),
      onOpen: (id) => {
        const first = here === undefined;
        here = id;
        if (!link) return;
        // A link that failed stays in the address, for Try again.
        if (first) return void (failed || window.history.replaceState({ program: id }, ''));
        failed?.remove();
        window.history.replaceState(null, '', site);
      },
    },
  });
}

// A link pasted into a tab that already shows the site changes only the fragment: no page load.
addEventListener('hashchange', () => {
  if (!readLink(location.search, location.hash)) return;
  ide?.destroy(); // saves what is in the editor
  setTimeout(() => location.reload(), 150);
});
