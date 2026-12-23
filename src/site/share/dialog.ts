/**
 * The Share pop-up: a choice of how to share, then a step at a time to a link (and embed code).
 *
 * Every hosted route ends on the same last step, which fetches the file exactly as a student's
 * browser will before it offers the link.
 */
import type { IdeHandle, LangId } from '../../ide';
import { download, h } from '../../ide/dom';
import { LANGUAGES, language } from '../../ide/languages';
import { EMBED_MAX, LINK_COMFORTABLE, LINK_MAX, codeLink, embedCode, hostedLink, languageOfFile, sourceFileName, type Extras, type Source } from './links';
import { fetchSource, getGist, getRepo, listFolder, listGists, listRepos, parseDriveAddress, parseGistAddress, parseRepoAddress, type Fetched, type Gist } from './sources';

const USER_KEY = 'multicoder-github-user';
type Nodes = (Node | string | null)[];
type Embed = 'link' | 'embed';
/** A line of a list to choose from; without `go` it cannot be chosen. */
interface Row {
  icon: string;
  name: string;
  note?: string;
  go?: () => void;
}

export function openShareDialog(ide: IdeHandle, site: string): void {
  void new ShareDialog(ide, site).home();
}

class ShareDialog {
  private dlg = h('dialog', { class: 'share', 'aria-labelledby': 'share-title' });
  private title = h('h2', { id: 'share-title', tabindex: '-1' });
  private step = h('p', { class: 'share-step' });
  private body = h('div', { class: 'share-body' });
  private foot = h('div', { class: 'share-foot' });
  /** Counts screens, so an answer that arrives after the user has moved on is dropped. */
  private screen = 0;

  private lang: LangId;
  private code: string;
  private input: string;
  private files: [string, string][];
  /** Data files that are not text, which a link cannot carry. */
  private leftOut: string[];

  constructor(ide: IdeHandle, private readonly site: string) {
    this.lang = ide.getLanguage();
    this.code = ide.getCode();
    this.input = ide.getInput();
    const files = ide.getFiles();
    this.files = files.flatMap((f) => (f.text === undefined ? [] : [[f.name, f.text] as [string, string]]));
    this.leftOut = files.filter((f) => f.text === undefined).map((f) => f.name);
    this.dlg.append(
      h('div', { class: 'share-head' }, h('div', {}, this.step, this.title), h('button', { class: 'share-x', title: 'Close', 'aria-label': 'Close', onclick: () => this.dlg.close() }, '✕')),
      this.body,
      this.foot,
    );
    this.dlg.addEventListener('close', () => {
      this.screen++;
      this.dlg.remove();
    });
  }

  private show(title: string, step: string, body: Nodes, foot: Nodes = []): number {
    this.title.textContent = title;
    this.step.textContent = step;
    this.step.hidden = !step;
    this.body.replaceChildren(...body.filter((n) => n !== null));
    this.foot.replaceChildren(...foot.filter((n) => n !== null));
    this.foot.hidden = !foot.length;
    if (!this.dlg.isConnected) {
      document.body.append(this.dlg);
      this.dlg.showModal();
    }
    this.body.scrollTop = 0;
    (this.body.querySelector<HTMLElement>('[autofocus]') ?? this.title).focus();
    return ++this.screen;
  }

  private get fileName() {
    return language(this.lang).fileName;
  }

  // ── the choice ──

  async home() {
    const program = { lang: this.lang, code: this.code };
    const [link, embed] = await Promise.all([codeLink(this.site, program), codeLink(this.site, program, true)]);
    const tooLong = (n: number, max: number) => `Your program is too long for this: it would make an address of ${n.toLocaleString()} characters, and the limit is ${max.toLocaleString()}. Use one of the options below instead.`;
    const option = (icon: string, name: string, what: string, go: () => void, problem = '') =>
      h('button', { class: 'share-option', disabled: !!problem, onclick: go },
        h('span', { class: 'share-icon', 'aria-hidden': 'true' }, icon),
        h('span', {}, h('b', {}, name), h('span', { class: problem ? 'share-why' : 'share-what' }, problem || what)),
      );
    this.show('Share your program', '', [
      h('p', { class: 'share-lead' }, `Give someone a link that opens your ${language(this.lang).label} program in MultiCoder, in the right language.`),
      option('🔗', 'Link', 'The program is inside the link itself. Nothing to set up.', () => this.inLink('link'), link.length > LINK_MAX ? tooLong(link.length, LINK_MAX) : ''),
      option('🧩', 'Embed code', 'HTML that puts the editor, with your program in it, on another web page.', () => this.inLink('embed'), embed.length > EMBED_MAX ? tooLong(embed.length, EMBED_MAX) : ''),
      option('📝', 'GitHub Gist', 'For one file of any length. Edit the gist and the same link gives the new version.', () => this.gistPut()),
      option('📁', 'GitHub repository', 'Choose a program file in one of your public repositories.', () => this.repoPut()),
      option('☁', 'Google Drive', 'Share a program file from your Drive.', () => this.drivePut()),
    ]);
  }

  private back(go: () => void) {
    return h('button', { class: 'share-btn', onclick: go }, '← Back');
  }

  // ── a link with the program inside, or the same as embed code ──

  private inLink(as: Embed) {
    const max = as === 'embed' ? EMBED_MAX : LINK_MAX;
    const out = h('div', {});
    const extras = this.extras((e) => void update(e));
    const update = async (e: Extras) => {
      const screen = this.screen;
      const link = await codeLink(this.site, { lang: this.lang, code: this.code, ...e }, as === 'embed');
      if (screen !== this.screen || e !== extras.latest()) return;
      out.replaceChildren(...(link.length > max ? [this.tooLongWithExtras(link.length, max)] : as === 'embed' ? this.embedResult(link, this.lang) : this.linkResult(link)));
    };
    this.show(as === 'embed' ? 'Embed code' : 'Share with a link', '', [
      as === 'embed'
        ? h('p', {}, 'Paste this HTML into another web page (many site builders, such as WordPress, Google Sites and Moodle, have an “embed” or “HTML” block for it). The editor and your program appear there and run in the visitor’s browser.')
        : null,
      extras.el,
      out,
      h('p', { class: 'share-note' }, 'This is a copy of the program as it is now: if you change the program, share it again.'),
    ], [this.back(() => void this.home())]);
    void update(extras.latest());
  }

  private tooLongWithExtras(n: number, max: number) {
    return h('p', { class: 'share-problem', role: 'alert' }, `With that included the address would be ${n.toLocaleString()} characters, over the limit of ${max.toLocaleString()}. Leave something out.`);
  }

  /** What else goes with the program: the Test Input and the data files, when there are any. */
  private extras(onChange: (e: Extras) => void): { el: HTMLElement | null; latest: () => Extras } {
    let now: Extras = {};
    const input = h('input', { type: 'checkbox' });
    const files = h('input', { type: 'checkbox' });
    input.checked = !!this.input;
    files.checked = !!this.files.length;
    const read = () => (now = { input: input.checked ? this.input : undefined, files: files.checked ? this.files : undefined });
    read();
    for (const box of [input, files]) box.addEventListener('change', () => onChange(read()));
    const names = this.files.map(([n]) => n).join(', ');
    const el = this.input || this.files.length || this.leftOut.length
      ? h('fieldset', { class: 'share-extras' },
          h('legend', {}, 'Send with it'),
          this.input ? h('label', {}, input, ' the Test Input') : null,
          this.files.length ? h('label', {}, files, ` the data file${this.files.length > 1 ? 's' : ''} (${names})`) : null,
          this.leftOut.length ? h('p', { class: 'share-note' }, `Not text, so a link cannot carry: ${this.leftOut.join(', ')}.`) : null,
        )
      : null;
    return { el, latest: () => now };
  }

  // ── results ──

  private copyBox(text: string, label: string, lines = 2) {
    const box = h('textarea', { class: 'share-copy', readonly: true, rows: lines, 'aria-label': label, spellcheck: 'false' });
    box.value = text;
    box.addEventListener('focus', () => box.select());
    return h('div', { class: 'share-copyrow' }, box, this.copyButton('Copy', () => text, true, box));
  }

  private copyButton(label: string, text: () => string, primary = false, box?: HTMLTextAreaElement) {
    const btn = h('button', { class: `share-btn${primary ? ' share-primary' : ''}` }, label);
    btn.addEventListener('click', () => {
      const said = (s: string) => {
        btn.textContent = s;
        setTimeout(() => (btn.textContent = label), 1500);
      };
      void (navigator.clipboard?.writeText(text()) ?? Promise.reject(new Error())).then(
        () => said('Copied ✓'),
        () => {
          // Clipboard access can be refused: leave it selected for Ctrl+C.
          box?.select();
          said(box ? 'Press Ctrl+C' : 'Copy failed');
        },
      );
    });
    return btn;
  }

  private linkResult(link: string): HTMLElement[] {
    return [
      this.copyBox(link, 'Share link'),
      ...(link.length > LINK_COMFORTABLE
        ? [h('p', { class: 'share-warn' }, `This link is ${link.length.toLocaleString()} characters long. Some email and chat apps cut long links short, so try it where you mean to post it, or use a gist for a short one.`)]
        : []),
      h('p', {}, h('a', { href: link, target: '_blank', rel: 'noopener' }, 'Try the link in a new tab ↗')),
    ];
  }

  private embedResult(link: string, lang: LangId): HTMLElement[] {
    return [
      this.copyBox(embedCode(link, `MultiCoder: ${language(lang).label}`), 'Embed code', 5),
      h('p', {}, h('a', { href: link, target: '_blank', rel: 'noopener' }, 'See what it shows ↗')),
      h('p', { class: 'share-note' }, 'Change height="600" to suit your page. A site that removes iframes from what you paste cannot show it: give a link there instead.'),
    ];
  }

  /** The last step of every hosted route: fetch the file as a student will, then offer the link. */
  private async check(source: Source, step: string, back: () => void) {
    const screen = this.show('Checking the file…', step, [h('p', { class: 'share-busy', role: 'status' }, 'Fetching it as your students’ browsers will…')], [this.back(back)]);
    let got: Fetched;
    try {
      got = await fetchSource(source, this.site);
    } catch (e) {
      if (screen !== this.screen) return;
      this.show('That did not work', step, [h('p', { class: 'share-problem', role: 'alert' }, (e as Error).message)], [
        this.back(back),
        h('button', { class: 'share-btn share-primary', onclick: () => void this.check(source, step, back) }, 'Check again'),
      ]);
      return;
    }
    if (screen !== this.screen) return;
    if (source.kind === 'drive' && got.name) source = { ...source, name: got.name };
    const name = sourceFileName(source) || 'the file';
    const known = languageOfFile(name);
    const select = h('select', { class: 'share-field' }, ...LANGUAGES.map((l) => h('option', { value: l.id }, l.label)));
    select.value = known ?? this.lang;
    const same = got.code.trimEnd() === this.code.trimEnd();
    const out = h('div', {});
    const extras = this.extras((e) => void update(e));
    const update = async (e: Extras) => {
      const at = this.screen;
      const lang = select.value as LangId;
      const [link, embed] = await Promise.all([hostedLink(this.site, source, lang, e), hostedLink(this.site, source, lang, e, true)]);
      if (at !== this.screen || e !== extras.latest() || lang !== select.value) return;
      out.replaceChildren(
        ...(link.length > LINK_MAX
          ? [this.tooLongWithExtras(link.length, LINK_MAX)]
          : [...this.linkResult(link), h('details', {}, h('summary', {}, 'Embed code for another website'), ...this.embedResult(embed, lang))]),
      );
    };
    select.addEventListener('change', () => void update(extras.latest()));
    this.show('Your link is ready', step, [
      h('p', { class: 'share-good' }, `✓ ${name} can be read by anyone with the link${same ? ', and matches the program in your editor.' : '.'}`),
      same ? null : h('p', { class: 'share-warn' }, 'It is not the same as the program in your editor. The link always opens the file, not what is in your editor.'),
      h('label', { class: 'share-label' }, known ? 'Opens in' : 'Which language is it?', select),
      extras.el,
      out,
      h('p', { class: 'share-note' }, `The link follows the file: change it on ${source.kind === 'drive' ? 'Google Drive (use “Manage versions” to upload over it)' : 'GitHub'} and the same link opens the new version, usually within a few minutes. Anyone who has already opened it keeps their copy in their History; opening the link again adds the new version.`),
    ], [this.back(back), h('button', { class: 'share-btn', onclick: () => this.dlg.close() }, 'Done')]);
    void update(extras.latest());
  }

  // ── wizard pieces ──

  private codeButtons() {
    return h('div', { class: 'share-row' },
      this.copyButton('Copy my program', () => this.code),
      h('button', { class: 'share-btn', onclick: () => download(this.fileName, this.code, 'text/plain') }, `Download ${this.fileName}`),
    );
  }

  private next(label: string, go: () => void) {
    return h('button', { class: 'share-btn share-primary', onclick: go }, label);
  }

  /** A step that asks for one line of text; `go` returns a problem to show, or nothing once it has moved on. */
  private ask(o: { title: string; step: string; intro: Nodes; label: string; placeholder: string; value?: string; back: () => void; go: (text: string) => Promise<string | void> | string | void }) {
    const input = h('input', { class: 'share-field', value: o.value ?? '', placeholder: o.placeholder, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', autofocus: true });
    const problem = h('p', { class: 'share-problem', role: 'alert', hidden: true });
    const btn = h('button', { class: 'share-btn share-primary', type: 'submit', form: 'share-form' }, 'Next →');
    const form = h('form', { id: 'share-form' }, h('label', { class: 'share-label' }, o.label, input), problem);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (btn.disabled) return;
      problem.hidden = true;
      btn.disabled = true;
      btn.textContent = 'Looking…';
      const screen = this.screen;
      void Promise.resolve()
        .then(() => o.go(input.value.trim()))
        .catch((err: Error) => err.message)
        .then((p) => {
          if (screen !== this.screen) return;
          btn.disabled = false;
          btn.textContent = 'Next →';
          problem.textContent = p || '';
          problem.hidden = !p;
        });
    });
    this.show(o.title, o.step, [...o.intro, form], [this.back(o.back), btn]);
  }

  /** A list to choose from, with a filter once it is long. */
  private list(rows: Row[], empty: string): HTMLElement {
    if (!rows.length) return h('p', { class: 'share-problem' }, empty);
    const items = rows.map((r) => {
      const btn = h('button', { class: 'share-item', disabled: !r.go, onclick: () => r.go?.() },
        h('span', { 'aria-hidden': 'true' }, r.icon), h('span', { class: 'share-item-name' }, r.name), r.note ? h('span', { class: 'share-item-note' }, r.note) : null);
      return { el: h('li', {}, btn), text: `${r.name} ${r.note ?? ''}`.toLowerCase() };
    });
    const ul = h('ul', { class: 'share-list' }, ...items.map((i) => i.el));
    if (rows.length < 9) return ul;
    const filter = h('input', { class: 'share-field', type: 'search', placeholder: 'Filter…', 'aria-label': 'Filter the list', autofocus: true });
    filter.addEventListener('input', () => {
      const q = filter.value.trim().toLowerCase();
      for (const i of items) i.el.hidden = !i.text.includes(q);
    });
    return h('div', {}, filter, ul);
  }

  private fileRow(name: string, go: () => void, note = ''): Row {
    const lang = languageOfFile(name);
    return { icon: '📄', name, note: lang ? [language(lang).label, note].filter(Boolean).join(' · ') : 'not a program MultiCoder can run', go: lang ? go : undefined };
  }

  private remembered = () => localStorage.getItem(USER_KEY) ?? '';
  private remember = (user: string) => localStorage.setItem(USER_KEY, user);

  // ── GitHub Gist ──

  private gistPut() {
    this.show('Put your program in a gist', 'GitHub Gist · step 1 of 4', [
      h('p', {}, 'A gist is a single file on GitHub. If your program is already in one, go straight to the next step.'),
      h('ol', { class: 'share-steps' },
        h('li', {}, 'Copy your program:', this.codeButtons()),
        h('li', {}, h('a', { href: 'https://gist.github.com/', target: '_blank', rel: 'noopener' }, 'Open gist.github.com ↗'), ' and sign in (a GitHub account is free).'),
        h('li', {}, 'In “Filename including extension” type ', h('code', {}, this.fileName), '. The ending tells MultiCoder the language.'),
        h('li', {}, 'Paste the program into the large box.'),
        h('li', {}, 'Open the arrow beside “Create secret gist”, choose ', h('b', {}, 'Create public gist'), ' and press it.'),
      ),
      h('p', { class: 'share-warn' }, 'Anyone can read a public gist, and your GitHub username is shown on it. Leave out names, passwords and anything else private.'),
    ], [this.back(() => void this.home()), this.next('It is in a gist →', () => this.gistFind())]);
  }

  private gistFind() {
    const step = 'GitHub Gist · step 2 of 4';
    this.ask({
      title: 'Find the gist',
      step,
      intro: [h('p', {}, 'Type your GitHub username to choose from your public gists, or paste the gist’s address.')],
      label: 'GitHub username or gist address',
      placeholder: 'username or https://gist.github.com/…',
      value: this.remembered(),
      back: () => this.gistPut(),
      go: async (text): Promise<string | void> => {
        const at = parseGistAddress(text);
        if (!at) return 'That is neither a GitHub username nor a gist’s address.';
        const screen = this.screen;
        if ('user' in at) {
          const gists = await listGists(at.user);
          if (screen !== this.screen) return;
          this.remember(at.user);
          return this.gistChoose(gists, `${at.user} has no public gists. If the gist is secret, paste its address instead.`);
        }
        if (at.file) return void this.check({ kind: 'gist', user: at.file.user, id: at.id, file: at.file.name }, 'GitHub Gist · step 4 of 4', () => this.gistFind());
        const gist = await getGist(at.id);
        if (screen !== this.screen) return;
        this.gistChoose([gist], 'That gist has no files.');
      },
    });
  }

  private gistChoose(gists: Gist[], empty: string) {
    const rows = gists.flatMap((g) =>
      g.files.map((file) => this.fileRow(file, () => void this.check({ kind: 'gist', user: g.user, id: g.id, file }, 'GitHub Gist · step 4 of 4', () => this.gistChoose(gists, empty)), g.description)),
    );
    this.show('Choose the file', 'GitHub Gist · step 3 of 4', [this.list(rows, empty)], [this.back(() => this.gistFind())]);
  }

  // ── GitHub repository ──

  private repoPut() {
    this.show('Put your program in a repository', 'GitHub repository · step 1 of 4', [
      h('p', {}, 'If the file is already in a public repository, go straight to the next step.'),
      h('ol', { class: 'share-steps' },
        h('li', {}, 'Download your program, and rename it if you like (keep the ending, which tells MultiCoder the language):', this.codeButtons()),
        h('li', {}, 'Open your repository on ', h('a', { href: 'https://github.com/', target: '_blank', rel: 'noopener' }, 'github.com ↗'), ', or make one with ', h('a', { href: 'https://github.com/new', target: '_blank', rel: 'noopener' }, 'New repository ↗'), '. It must be ', h('b', {}, 'Public'), '.'),
        h('li', {}, 'Choose ', h('b', {}, 'Add file → Upload files'), ', drop the file in and press ', h('b', {}, 'Commit changes'), '.'),
      ),
      h('p', { class: 'share-warn' }, 'Anyone can read everything in a public repository, including earlier versions of its files. Leave out names, passwords and anything else private.'),
    ], [this.back(() => void this.home()), this.next('It is in a repository →', () => this.repoFind())]);
  }

  private repoFind() {
    this.ask({
      title: 'Find the repository',
      step: 'GitHub repository · step 2 of 4',
      intro: [h('p', {}, 'Type your GitHub username to choose from your public repositories, or paste the address of a repository, a folder or the file itself.')],
      label: 'GitHub username or address',
      placeholder: 'username or https://github.com/…',
      value: this.remembered(),
      back: () => this.repoPut(),
      go: async (text): Promise<string | void> => {
        const at = parseRepoAddress(text);
        if (!at) return 'That is neither a GitHub username nor a github.com address.';
        const screen = this.screen;
        if (!('repo' in at)) {
          const repos = await listRepos(at.user);
          if (screen !== this.screen) return;
          this.remember(at.user);
          return this.repoChoose(at.user, repos);
        }
        if (at.isFile) return void this.check({ kind: 'github', path: `${at.user}/${at.repo}/${at.branch}/${at.path}` }, 'GitHub repository · step 4 of 4', () => this.repoFind());
        const branch = at.branch ?? (await getRepo(at.user, at.repo)).default_branch;
        if (screen === this.screen) await this.folder(at.user, at.repo, branch, at.path, () => this.repoFind());
      },
    });
  }

  private repoChoose(user: string, repos: Awaited<ReturnType<typeof listRepos>>) {
    const again = () => this.repoChoose(user, repos);
    this.show('Choose the repository', 'GitHub repository · step 3 of 4', [
      this.list(repos.map((r) => ({ icon: '📁', name: r.name, note: r.description ?? '', go: () => void this.folder(user, r.name, r.default_branch, '', again) })), `${user} has no public repositories.`),
      repos.length === 100 ? h('p', { class: 'share-note' }, 'These are the 100 changed most recently. For another, go back and paste its address.') : null,
    ], [this.back(() => this.repoFind())]);
  }

  private async folder(user: string, repo: string, branch: string, path: string, out: () => void): Promise<void> {
    const step = 'GitHub repository · step 3 of 4';
    const up = path ? () => void this.folder(user, repo, branch, path.split('/').slice(0, -1).join('/'), out) : out;
    const where = h('p', { class: 'share-path' }, `${user}/${repo}${path ? `/${path}` : ''}`);
    const screen = this.show('Choose the file', step, [where, h('p', { class: 'share-busy', role: 'status' }, 'Looking…')], [this.back(up)]);
    try {
      const entries = await listFolder(user, repo, branch, path);
      if (screen !== this.screen) return;
      const here = () => void this.folder(user, repo, branch, path, out);
      const rows = entries.map((e): Row =>
        e.type === 'dir'
          ? { icon: '📁', name: e.name, go: () => void this.folder(user, repo, branch, e.path, out) }
          : this.fileRow(e.name, () => void this.check({ kind: 'github', path: `${user}/${repo}/${branch}/${e.path}` }, 'GitHub repository · step 4 of 4', here)),
      );
      this.show('Choose the file', step, [where, this.list(rows, 'There are no files here.')], [this.back(up)]);
    } catch (e) {
      if (screen === this.screen) this.show('Choose the file', step, [where, h('p', { class: 'share-problem', role: 'alert' }, (e as Error).message)], [this.back(up)]);
    }
  }

  // ── Google Drive ──

  private drivePut() {
    this.show('Put your program in Google Drive', 'Google Drive · step 1 of 4', [
      h('p', {}, 'If the file is already in your Drive, go straight to the next step.'),
      h('ol', { class: 'share-steps' },
        h('li', {}, 'Download your program, and rename it if you like (keep the ending, which tells MultiCoder the language):', h('div', { class: 'share-row' }, h('button', { class: 'share-btn', onclick: () => download(this.fileName, this.code, 'text/plain') }, `Download ${this.fileName}`))),
        h('li', {}, h('a', { href: 'https://drive.google.com/', target: '_blank', rel: 'noopener' }, 'Open Google Drive ↗'), ' and drop the file in. (Upload the file itself: a Google Doc with code pasted into it will not work.)'),
      ),
    ], [this.back(() => void this.home()), this.next('It is in my Drive →', () => this.driveShare())]);
  }

  private driveShare() {
    this.show('Make the file public', 'Google Drive · step 2 of 4', [
      h('ol', { class: 'share-steps' },
        h('li', {}, 'In Drive, right-click the file and choose ', h('b', {}, 'Share → Share'), '.'),
        h('li', {}, 'Under ', h('b', {}, 'General access'), ' change “Restricted” to ', h('b', {}, 'Anyone with the link'), ', and leave the role as ', h('b', {}, 'Viewer'), '.'),
        h('li', {}, 'Press ', h('b', {}, 'Copy link'), ', then ', h('b', {}, 'Done'), '.'),
      ),
      h('p', { class: 'share-warn' }, h('b', {}, 'This makes the file public. '), 'Anyone who has the link, or is sent it, can open the file without signing in, and may see your name as its owner. Share only the code file, never a folder, and check there are no names, passwords or other private details in it. To undo it later, set General access back to Restricted.'),
      h('p', { class: 'share-note' }, 'School and work accounts often do not offer “Anyone with the link”. A personal Google account or a GitHub gist will do instead.'),
    ], [this.back(() => this.drivePut()), this.next('I have copied the link →', () => this.driveFind())]);
  }

  private driveFind() {
    this.ask({
      title: 'Paste the link',
      step: 'Google Drive · step 3 of 4',
      intro: [],
      label: 'The link you copied from Google Drive',
      placeholder: 'https://drive.google.com/file/d/…/view?usp=sharing',
      back: () => this.driveShare(),
      go: (text): string | void => {
        const at = parseDriveAddress(text);
        if ('problem' in at) return at.problem;
        void this.check({ kind: 'drive', id: at.id }, 'Google Drive · step 4 of 4', () => this.driveFind());
      },
    });
  }
}
