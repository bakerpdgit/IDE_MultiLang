import { expect, test, type Page } from '@playwright/test';
import { openFresh, setCode, watchForErrors } from './helpers';

// Suggestions as you type (src/ide/complete/): Jedi for Python in a worker of its own, Roslyn for C#
// and VB in the .NET run worker, declared types for Java and C++, kinds of value for JavaScript, and
// the switch that turns them all off.

const list = (page: Page) => page.locator('.cm-tooltip-autocomplete');

/** Put the cursor at the end of the program. */
async function toEnd(page: Page) {
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
}

/**
 * Accept the chosen suggestion. CodeMirror ignores Enter for 75 ms after a list opens or changes (so
 * a fast typist's Enter is a new line), which a test is quick enough to fall into.
 */
async function acceptSoon(page: Page) {
  await page.waitForTimeout(200);
  await page.keyboard.press('Enter');
}

/**
 * Type `chars` at the end of the program until the list offers `want`. Before Jedi is ready a dot
 * offers nothing, so the characters are taken back and typed again until it is.
 */
async function typeUntil(page: Page, chars: string, want: string, timeout = 90_000) {
  await expect(async () => {
    await page.keyboard.press('Escape');
    await toEnd(page);
    await page.keyboard.type(chars);
    try {
      await expect(list(page).getByRole('option', { name: want, exact: false }).first()).toBeVisible({ timeout: 3000 });
    } catch (e) {
      for (let i = 0; i < chars.length; i++) await page.keyboard.press('Backspace');
      throw e;
    }
  }).toPass({ timeout });
}

test('Python: Jedi knows a list’s and a module’s members, and describes one', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'python', 'import math\nnums = [3, 1, 2]\n');
  await typeUntil(page, 'nums.', 'append');
  await expect(list(page)).toContainText('sort');
  await page.keyboard.press('Escape');
  await page.keyboard.type('\nmath.sq');
  await expect(list(page).getByRole('option', { name: 'sqrt' })).toBeVisible();
  // The signature and docs, shown beside the chosen item.
  await expect(page.locator('.cm-completionInfo .cm-jedi-sig')).toContainText('sqrt(');
  await acceptSoon(page);
  await expect.poll(() => page.evaluate(() => (window as unknown as { multicoder: { getCode(): string } }).multicoder.getCode())).toContain('math.sqrt');
  expect(errors).toEqual([]);
});

test('Python: suggestions keep coming while a program runs', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'python', 'word = "hello"\nwhile True:\n    pass\n');
  await typeUntil(page, '\nword.', 'upper');
  await page.keyboard.press('Escape');
  for (let i = 0; i < 6; i++) await page.keyboard.press('Backspace');
  await page.getByRole('button', { name: /^Run/ }).click();
  await expect(page.getByRole('button', { name: /Stop/ })).toBeEnabled();
  await toEnd(page);
  await page.keyboard.type('\nword.');
  await expect(list(page).getByRole('option', { name: 'upper', exact: true })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: /Stop/ }).click();
  expect(errors).toEqual([]);
});

test('Java: keywords, classes and the sout template', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'java', 'public class Main {\n    public static void main(String[] args) {\n        int total = 0;\n    }\n}\n');
  await page.locator('.cm-line', { hasText: 'int total' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type('\nsou');
  await expect(list(page).getByRole('option', { name: /sout/ })).toBeVisible();
  await acceptSoon(page);
  await expect.poll(() => page.evaluate(() => (window as unknown as { multicoder: { getCode(): string } }).multicoder.getCode())).toContain('System.out.println();');
  await page.keyboard.press('Escape');
  await page.keyboard.press('End');
  await page.keyboard.type('\nSca');
  await expect(list(page).getByRole('option', { name: 'Scanner' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('C# and VB: Roslyn knows a value’s members, extension methods included', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'csharp', 'var names = new List<string>();\nnames.Add("Ada");\n');
  // Until .NET has loaded, a dot offers only the program's own words.
  await typeUntil(page, 'names.', 'AddRange', 150_000);
  await expect(page.locator('.cm-completionInfo .cm-jedi-sig')).toContainText('List<string>.Add');
  // LINQ's extension methods too (the list shows only its first hundred until narrowed).
  await page.keyboard.type('Wh');
  await expect(list(page).getByRole('option', { name: /^Where/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await setCode(page, 'vb', 'Module Program\n    Sub Main()\n        Dim word As String = "hi"\n    End Sub\nEnd Module\n');
  await page.locator('.cm-line', { hasText: 'Dim word' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type('\nword.Sub');
  await expect(list(page).getByRole('option', { name: /^Substring/ })).toBeVisible({ timeout: 15_000 });
  expect(errors).toEqual([]);
});

test('JavaScript, Java and C++: members of what is before the dot', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'javascript', 'const words = "a b".split(" ");\n');
  await toEnd(page);
  await page.keyboard.type('words.');
  await expect(list(page).getByRole('option', { name: 'join', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  for (let i = 0; i < 'words.'.length; i++) await page.keyboard.press('Backspace');
  await page.keyboard.type('Math.sq');
  await expect(list(page).getByRole('option', { name: 'sqrt', exact: true })).toBeVisible();

  await setCode(page, 'java', 'import java.util.*;\n\npublic class Main {\n    public static void main(String[] args) {\n        ArrayList<String> names = new ArrayList<>();\n    }\n}\n');
  await page.locator('.cm-line', { hasText: 'ArrayList<String> names' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type('\nnames.get(0).toU');
  await expect(list(page).getByRole('option', { name: /^toUpperCase/ })).toBeVisible();

  await setCode(page, 'cpp', '#include <bits/stdc++.h>\nusing namespace std;\n\nint main() {\n    vector<string> words;\n}\n');
  await page.locator('.cm-line', { hasText: 'vector<string> words' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type('\nwords[0].sub');
  await expect(list(page).getByRole('option', { name: /^substr/ })).toBeVisible();
  await expect(page.locator('.cm-completionInfo .cm-jedi-sig')).toContainText('substr(');
  expect(errors).toEqual([]);
});

test('autocomplete off: no suggestions at all, in any language', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await page.evaluate(() => (window as unknown as { multicoder: { setAutocomplete(on: boolean): void } }).multicoder.setAutocomplete(false));
  await setCode(page, 'java', 'public class Main {\n}\n');
  await toEnd(page);
  await page.keyboard.type('Sca');
  await page.keyboard.press('Control+Space');
  await page.waitForTimeout(800);
  await expect(list(page)).toHaveCount(0);
  await setCode(page, 'python', 'nums = [1]\n');
  await toEnd(page);
  await page.keyboard.type('pri');
  await page.waitForTimeout(800);
  await expect(list(page)).toHaveCount(0);
  // Back on, and the site's ⚙ Settings switch does the same.
  await page.getByRole('button', { name: 'Settings' }).click();
  const box = page.getByLabel('Suggestions as you type');
  await expect(box).toBeChecked();
  await box.uncheck();
  await box.check();
  await page.keyboard.press('Escape');
  await setCode(page, 'java', 'public class Main {\n}\n');
  await toEnd(page);
  await page.keyboard.type('Sca');
  await expect(list(page).getByRole('option', { name: 'Scanner' })).toBeVisible();
  expect(errors).toEqual([]);
});
