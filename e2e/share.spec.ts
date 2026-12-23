import { expect, test, type Browser, type Page } from '@playwright/test';
import { openFresh, runAndWait, setCode, watchForErrors } from './helpers';

/** Sharing: every route from the Share pop-up to a link, and what the link opens. GitHub and Drive are played by the test. */

const ID = 'e4c49b98b24772a9ec13b4ad350d1b4c';
const DRIVE = '1AbC_def-GHIJKLMNOP';
const share = (page: Page) => page.getByRole('dialog');
const code = (page: Page) => page.evaluate(() => (window as unknown as { multicoder: { getCode(): string } }).multicoder.getCode());

async function openDialog(page: Page) {
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(share(page).getByRole('heading', { name: 'Share your program' })).toBeVisible();
}
const theLink = async (page: Page) => {
  const box = share(page).getByRole('textbox', { name: 'Share link' });
  await expect(box).toHaveValue(/^http/);
  return box.inputValue();
};

/** What GitHub and Drive would answer. `files` can be changed as the test goes. */
async function hosts(page: Page, files: Record<string, string>) {
  await page.route('https://api.github.com/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const answers: Record<string, unknown> = {
      '/users/ann/gists': [{ id: ID, description: 'Week 1', owner: { login: 'ann' }, files: { 'hello.py': {}, 'notes.txt': {} } }],
      '/users/ann/repos': [{ name: 'lessons', description: 'Code', default_branch: 'trunk' }],
      '/repos/ann/lessons/contents/': [{ name: 'README.md', path: 'README.md', type: 'file' }, { name: 'week 1', path: 'week 1', type: 'dir' }],
      '/repos/ann/lessons/contents/week%201': [{ name: 'Main.java', path: 'week 1/Main.java', type: 'file' }],
    };
    return path in answers ? route.fulfill({ json: answers[path], headers: { 'Access-Control-Allow-Origin': '*' } }) : route.fulfill({ status: 404, json: {}, headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await page.route(/githubusercontent\.com/, (route) => {
    const body = files[decodeURIComponent(new URL(route.request().url()).pathname)];
    return route.fulfill({ status: body === undefined ? 404 : 200, body: body ?? '', headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await page.route('**/api/drive/**', (route) => {
    const body = files.drive;
    return body === undefined ? route.fulfill({ status: 403, body: '' }) : route.fulfill({ body, headers: { 'X-File-Name': 'Program.vb' } });
  });
}

/** Someone else's browser: nothing saved in it. */
async function student(browser: Browser, link: string, files: Record<string, string> = {}): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await hosts(page, files);
  await page.goto(link);
  await expect.poll(() => page.evaluate(() => (window.history.state as { program?: string } | null)?.program ?? '')).not.toBe('');
  return page;
}

test('a link with the program inside opens it for someone else, input and files too', async ({ page, browser }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'javascript', "const fs = require('fs');\nconsole.log(fs.readFileSync('d.txt', 'utf8') + fs.readFileSync(0, 'utf8'));\n", 'typed');
  await page.evaluate(() => (window as unknown as { multicoder: { setFile(n: string, c: string): void } }).multicoder.setFile('d.txt', 'from file '));
  await openDialog(page);
  await share(page).getByRole('button', { name: /^.*Link The program/ }).click();
  const link = await theLink(page);
  expect(link).toContain('#code=');

  const other = await student(browser, link);
  await expect(other.getByRole('combobox', { name: 'Language' })).toHaveValue('javascript');
  expect(await runAndWait(other)).toContain('from file typed');
  expect(errors).toEqual([]);
});

test('a program too long for a link greys the option out and says why; embed code still works', async ({ page }) => {
  await openFresh(page);
  // Random enough not to compress away.
  const long = Array.from({ length: 700 }, (_, i) => `x${i} = "${Math.sin(i + 1).toString(36).slice(3, 15)}"`).join('\n');
  await setCode(page, 'python', long);
  await openDialog(page);
  const link = share(page).getByRole('button', { name: /Link.*too long/ });
  await expect(link).toBeDisabled();
  await expect(link).toContainText('the limit is 8,000');
  await expect(share(page).getByRole('button', { name: /Embed code/ })).toBeEnabled();
});

test('a share link adds to the history: changes are kept, and the link again gives a fresh copy', async ({ page }) => {
  await openFresh(page);
  await setCode(page, 'python', 'print("mine")\n');
  await page.getByRole('button', { name: 'History' }).click();
  await page.waitForTimeout(900); // the code is saved 600 ms after it changes, and that the panel is open at once
  const rows = page.locator('.mlide-history-open');
  const files: Record<string, string> = { [`/ann/${ID}/raw/hello.py`]: 'print("one")\n' };
  await hosts(page, files);
  const link = `/?lang=python&gist=ann/${ID}/hello.py`;
  const text = page.locator('.cm-content');
  await page.goto(link);
  await expect(text).toContainText('one');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Shared: hello.py from a GitHub gist');

  // Unchanged, following the link again brings it up to date rather than repeating it.
  files[`/ann/${ID}/raw/hello.py`] = 'print("two")\n';
  await page.goto('/');
  await page.goto(link);
  await expect(text).toContainText('two');
  await expect(rows).toHaveCount(2);

  // Changed, a reload comes back to it, and the link again adds a new one.
  await page.evaluate(() => (window as unknown as { multicoder: { setCode(c: string): void } }).multicoder.setCode('print("my answer")\n'));
  await page.waitForTimeout(900);
  await page.reload();
  await expect(text).toContainText('my answer');
  await page.goto('/');
  await expect(text).toContainText('my answer');
  await page.goto(link);
  await expect(text).toContainText('two');
  await expect(rows).toHaveCount(3);
  await rows.filter({ hasText: 'my answer' }).click();
  await expect(text).toContainText('my answer');
  await expect(page).toHaveURL(/\/$/); // so a reload stays here

  // Gone from GitHub.
  delete files[`/ann/${ID}/raw/hello.py`];
  await page.goto(link);
  await expect(page.getByRole('alert')).toContainText('no such file');
  await expect(text).toContainText('my answer');
  await rows.filter({ hasText: 'mine' }).click();
  await expect(text).toContainText('mine');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a shared program can be reset: to the online version, or the one opened if that has gone', async ({ page }) => {
  await openFresh(page);
  const text = page.locator('.cm-content');
  const rows = page.locator('.mlide-history-item');
  const change = (c: string) => page.evaluate((x) => (window as unknown as { multicoder: { setCode(c: string): void } }).multicoder.setCode(x), c);
  const dialog = page.getByRole('dialog');
  const files: Record<string, string> = { [`/ann/${ID}/raw/hello.py`]: 'print("one")\n' };
  await hosts(page, files);
  await page.goto(`/?lang=python&gist=ann/${ID}/hello.py`);
  await expect(text).toContainText('one');
  await page.getByRole('button', { name: 'History' }).click();
  const reset = rows.filter({ hasText: 'hello.py' }).getByRole('button', { name: /^Reset/ });

  // Cancelled, nothing changes. A program of one's own has nothing to reset to.
  await change('print("my answer")\n');
  await page.waitForTimeout(900);
  await reset.click();
  await expect(dialog).toContainText('Your changes to this program will be lost');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(text).toContainText('my answer');
  await page.getByRole('button', { name: 'New program' }).click();
  await change('# mine\n');
  await page.waitForTimeout(900);
  await expect(rows).toHaveCount(2);
  await expect(page.getByRole('button', { name: /^Reset/ })).toHaveCount(1);

  // From another program, and after the sharer has corrected it.
  files[`/ann/${ID}/raw/hello.py`] = 'print("corrected")\n';
  await reset.click();
  await expect(dialog).toContainText('changed since you opened it');
  await dialog.getByRole('button', { name: 'Reset' }).click();
  await expect(text).toContainText('corrected');
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: '# mine' })).toHaveCount(1);

  // Gone: back to the version last fetched. Typed but not yet saved counts as a change.
  delete files[`/ann/${ID}/raw/hello.py`];
  await change('print("broken")\n');
  await reset.click();
  await expect(dialog).toContainText('could not be fetched');
  await dialog.getByRole('button', { name: 'Reset' }).click();
  await expect(text).toContainText('corrected');
  await page.waitForTimeout(900);
  await page.reload();
  await expect(text).toContainText('corrected');
});

test('a program held in its link is reset to it, input and files too', async ({ page, browser }) => {
  await openFresh(page);
  await setCode(page, 'javascript', 'console.log("given");\n', '5');
  await openDialog(page);
  await share(page).getByRole('button', { name: /^.*Link The program/ }).click();
  const other = await student(browser, await theLink(page));
  await expect(other.locator('.cm-content')).toContainText('given');
  await other.evaluate(() => {
    const m = (window as unknown as { multicoder: { setCode(c: string): void; setInput(i: string): void } }).multicoder;
    m.setCode('// spoilt');
    m.setInput('9');
  });
  await other.waitForTimeout(900);
  await other.reload();
  await expect(other.locator('.cm-content')).toContainText('spoilt');
  await other.getByRole('button', { name: 'History' }).click();
  await other.getByRole('button', { name: /^Reset/ }).click();
  await other.getByRole('dialog').getByRole('button', { name: 'Reset' }).click();
  await expect(other.locator('.cm-content')).toContainText('given');
  await expect(other.getByRole('textbox', { name: 'Test Input' })).toHaveValue('5');
});

test('GitHub Gist: from a username to a link', async ({ page, browser }) => {
  const errors = watchForErrors(page, [/404/]);
  const files: Record<string, string> = { [`/ann/${ID}/raw/hello.py`]: 'print("gist")\n' };
  await hosts(page, files);
  await openFresh(page);
  await setCode(page, 'cpp', 'int main() {}\n');
  await openDialog(page);
  const d = share(page);
  await d.getByRole('button', { name: /GitHub Gist/ }).click();
  await expect(d).toContainText('main.cpp');
  await d.getByRole('button', { name: /It is in a gist/ }).click();
  await d.getByRole('textbox').fill('nobody-here');
  await d.getByRole('textbox').press('Enter');
  await expect(d.getByRole('alert')).toContainText('nothing public there');
  await d.getByRole('textbox').fill('ann');
  await d.getByRole('button', { name: 'Next →' }).click();
  await expect(d.getByRole('button', { name: /notes\.txt/ })).toBeDisabled();
  await d.getByRole('button', { name: /hello\.py/ }).click();
  await expect(d).toContainText('not the same as the program in your editor');
  const link = await theLink(page);
  expect(link).toContain(`?lang=python&gist=ann/${ID}/hello.py`);
  const other = await student(browser, link, files);
  await expect(other.getByRole('combobox', { name: 'Language' })).toHaveValue('python');
  expect(await code(other)).toBe('print("gist")\n');
  expect(errors).toEqual([]);
});

test('GitHub repository: browse to a file in a folder, or paste its address', async ({ page, browser }) => {
  const files = { '/ann/lessons/trunk/week 1/Main.java': 'public class Main {}\n' };
  await hosts(page, files);
  await openFresh(page);
  await openDialog(page);
  const d = share(page);
  await d.getByRole('button', { name: /GitHub repository/ }).click();
  await d.getByRole('button', { name: /It is in a repository/ }).click();
  await d.getByRole('textbox').fill('ann');
  await d.getByRole('textbox').press('Enter');
  await d.getByRole('button', { name: /lessons/ }).click();
  await d.getByRole('button', { name: /week 1/ }).click();
  await d.getByRole('button', { name: /Main\.java/ }).click();
  const link = await theLink(page);
  const other = await student(browser, link, files);
  await expect(other.getByRole('combobox', { name: 'Language' })).toHaveValue('java');
  expect(await code(other)).toBe('public class Main {}\n');

  // Back out to the address box, and paste the file's own address.
  await d.getByRole('button', { name: '← Back' }).click();
  await expect(d.getByRole('button', { name: /Main\.java/ })).toBeVisible();
  for (const next of [/week 1/, /lessons/]) {
    await d.getByRole('button', { name: '← Back' }).click();
    await expect(d.getByRole('button', { name: next })).toBeVisible();
  }
  await d.getByRole('button', { name: '← Back' }).click();
  await d.getByRole('textbox').fill('https://github.com/ann/lessons/blob/trunk/week%201/Main.java');
  await d.getByRole('textbox').press('Enter');
  expect(await theLink(page)).toBe(link);
});

test('Google Drive: warns, explains a private file, then gives a link in the right language', async ({ page, browser }) => {
  const files: Record<string, string> = {};
  await hosts(page, files);
  await openFresh(page);
  await openDialog(page);
  const d = share(page);
  await d.getByRole('button', { name: /Google Drive/ }).click();
  await d.getByRole('button', { name: /It is in my Drive/ }).click();
  await expect(d).toContainText('This makes the file public.');
  await d.getByRole('button', { name: /I have copied the link/ }).click();
  await d.getByRole('textbox').fill('https://drive.google.com/drive/folders/abc');
  await d.getByRole('textbox').press('Enter');
  await expect(d.getByRole('alert')).toContainText('folder');
  await d.getByRole('textbox').fill(`https://drive.google.com/file/d/${DRIVE}/view?usp=sharing`);
  await d.getByRole('textbox').press('Enter');
  await expect(d.getByRole('alert')).toContainText('not shared publicly');
  files.drive = 'Module Program\nEnd Module\n';
  await d.getByRole('button', { name: 'Check again' }).click();
  const link = await theLink(page);
  expect(link).toContain(`?lang=vb&drive=${DRIVE}&name=Program.vb`);
  const other = await student(browser, link, files);
  await expect(other.getByRole('combobox', { name: 'Language' })).toHaveValue('vb');
  expect(await code(other)).toBe('Module Program\nEnd Module\n');
});

test("embed code runs the program in another site's page", async ({ page, context }) => {
  // Chromium stops a public page framing localhost, which is where this test's site is.
  await context.grantPermissions(['local-network-access']);
  await openFresh(page);
  await setCode(page, 'python', 'print("embedded", input())\n', 'here');
  await openDialog(page);
  await share(page).getByRole('button', { name: /Embed code/ }).click();
  const box = share(page).getByRole('textbox', { name: 'Embed code' });
  await expect(box).toHaveValue(/^<iframe/);
  const html = await box.inputValue();
  await page.route('https://school.test/', (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>School</title><h1>Lesson</h1>${html}` }));
  await page.goto('https://school.test/');
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('.cm-content')).toContainText('embedded');
  await expect(frame.locator('.site-header')).toHaveCount(0);
  await expect(frame.getByRole('link', { name: /Open in MultiCoder/ })).toHaveAttribute('href', /\/#code=/);
  await frame.getByRole('button', { name: /^Run/ }).click();
  await expect(frame.locator('.mlide-output')).toContainText('embedded here', { timeout: 90_000 });
});

test('a damaged link says so and leaves a working editor; a link pasted into an open tab opens', async ({ page }) => {
  await openFresh(page);
  await setCode(page, 'vb', "' shared\n");
  await openDialog(page);
  await share(page).getByRole('button', { name: /^.*Link The program/ }).click();
  const link = await theLink(page);
  await page.goto('/#code=nonsense');
  await expect(page.getByRole('alert')).toContainText('could not be opened');
  await page.waitForFunction(() => 'multicoder' in window);
  await page.evaluate((l) => (location.href = l), link);
  await expect(page.locator('.cm-content')).toContainText('shared');
});
