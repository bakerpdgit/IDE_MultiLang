import { expect, test, type Page } from '@playwright/test';
import { openFresh, runAndWait, setCode, watchForErrors } from './helpers';

const panel = (page: Page) => page.getByRole('region', { name: 'History' });
const rows = (page: Page) => panel(page).locator('.mlide-history-open');
const code = (page: Page) => page.locator('.cm-content');
const New = (page: Page) => page.getByRole('button', { name: 'New program' }).click();
const saved = (page: Page) => page.waitForTimeout(900); // saved 600 ms after typing
const replace = (page: Page, text: string) => page.evaluate((c) => (window as unknown as { multicoder: { setCode(c: string): void } }).multicoder.setCode(c), text);

test('New keeps the old program; an old one changed and run comes to the top, with its own input', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await page.getByRole('button', { name: 'History' }).click();
  await expect(rows(page)).toHaveCount(1); // the new program, not in the list proper yet
  await setCode(page, 'javascript', '// one\nconsole.log(1);\n', 'input one');
  await saved(page);
  await New(page);
  await New(page);
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).first()).toContainText('New program');
  await replace(page, '// two\n');
  await saved(page);
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).first()).toContainText('// two');

  await rows(page).nth(1).click();
  await expect(code(page)).toContainText('// one');
  await expect(page.getByRole('textbox', { name: 'Test Input' })).toHaveValue('input one');
  // Undo stays within the program.
  await code(page).click();
  await page.keyboard.press('Control+z');
  await expect(code(page)).toContainText('// one');
  // Looking at it, or running it unchanged, does not move it.
  await runAndWait(page);
  await expect(rows(page).first()).toContainText('// two');
  await replace(page, '// one, changed\nconsole.log(3);\n');
  await runAndWait(page);
  await expect(rows(page).first()).toContainText('// one, changed');

  await page.reload();
  await expect(code(page)).toContainText('// one, changed');
  await expect(rows(page)).toHaveCount(2);
  expect(errors).toEqual([]);
});

test('languages: a new program takes the one chosen, otherwise each goes back to its last program', async ({ page }) => {
  await openFresh(page);
  await page.getByRole('button', { name: 'History' }).click();
  await setCode(page, 'python', '# mine\n');
  const lang = page.getByRole('combobox', { name: 'Language' });
  await lang.selectOption('javascript');
  await expect(code(page)).toContainText('readFileSync');
  await lang.selectOption('python');
  await expect(code(page)).toContainText('# mine');
  await New(page);
  await lang.selectOption('javascript');
  await lang.selectOption('python');
  await expect(code(page)).toContainText('What is your name');
  await expect(rows(page).first()).toContainText('New program');
});

test('deleting a program, and keeping fewer', async ({ page }) => {
  await openFresh(page);
  await page.getByRole('button', { name: 'History' }).click();
  for (let i = 1; i <= 12; i++) {
    await New(page);
    await replace(page, `# number ${i}\n`);
  }
  await saved(page);
  await expect(rows(page)).toHaveCount(12);
  await panel(page).getByRole('button', { name: /^Delete/ }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(rows(page).first()).toContainText('New program');
  await expect(rows(page).nth(1)).toContainText('number 11');
  await panel(page).getByRole('combobox').selectOption('10');
  await expect(page.getByRole('dialog')).toContainText('oldest program will be deleted');
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(rows(page)).toHaveCount(11); // ten and the new one
  await expect(rows(page).last()).toContainText('number 2');
  await expect(panel(page).getByRole('combobox')).toHaveValue('10');
});

test('work saved before there was a history is taken into it', async ({ page }) => {
  await openFresh(page);
  // From a page with no editor: one still starting up would save its empty history over this.
  await page.goto('/help.html');
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        const r = indexedDB.open('ide-multilang', 1);
        r.onupgradeneeded = () => void r.result.createObjectStore('kv');
        r.onsuccess = () => {
          const t = r.result.transaction('kv', 'readwrite');
          const s = t.objectStore('kv');
          s.clear();
          for (const [k, v] of [['solo:lang', 'java'], ['solo:code:java', '// old java\n'], ['solo:code:python', '# old python\n'], ['solo:input', '5']]) s.put(v, k!);
          t.oncomplete = () => (r.result.close(), done());
        };
      }),
  );
  await page.goto('/');
  await expect(code(page)).toContainText('old java');
  await expect(page.getByRole('textbox', { name: 'Test Input' })).toHaveValue('5');
  await page.getByRole('button', { name: 'History' }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).nth(1)).toContainText('old python');
});
