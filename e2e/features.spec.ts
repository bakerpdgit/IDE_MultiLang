import { expect, test } from '@playwright/test';
import { openFresh, runAndWait, setCode, watchForErrors } from './helpers';

test('the page loads with no errors and the Help page offers the bundle', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await expect(page.getByRole('combobox', { name: 'Language' })).toBeVisible();
  await page.getByRole('link', { name: 'Help & embedding' }).click();
  await expect(page.getByRole('heading', { name: 'Embedding the editor in another site' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Download the embed bundle/ })).toHaveAttribute('href', './downloads/multicoder-embed.zip');
  expect(errors).toEqual([]);
});

// [language, program, the line its first step is on]
for (const [lang, code, first] of [
  ['python', 'nums = [1, 2]\nalias = nums\nalias.append(3)\ntotal = sum(nums)\nprint(total)\n', 1],
  ['javascript', 'const nums = [1, 2];\nconst alias = nums;\nalias.push(3);\nconst total = nums.reduce((a, b) => a + b, 0);\nconsole.log(total);\n', 1],
  ['csharp', 'var nums = new List<int> { 1, 2 };\nvar alias = nums;\nalias.Add(3);\nvar total = nums.Sum();\nConsole.WriteLine(total);\n', 1],
  [
    'vb',
    'Module Program\n    Sub Main()\n        Dim nums As New List(Of Integer) From {1, 2}\n        Dim other = nums\n        other.Add(3)\n' +
      '        Dim total = nums.Sum()\n        Console.WriteLine(total)\n    End Sub\nEnd Module\n',
    3,
  ],
  [
    'java',
    'import java.util.*;\n\npublic class Main {\n    public static void main(String[] args) {\n' +
      '        List<Integer> nums = new ArrayList<>(List.of(1, 2));\n        List<Integer> alias = nums;\n        alias.add(3);\n' +
      '        int total = 0;\n        for (int n : nums) total += n;\n        System.out.println(total);\n    }\n}\n',
    5,
  ],
  [
    'cpp',
    '#include <iostream>\n#include <vector>\nusing namespace std;\n\nint main() {\n    vector<int> nums = {1, 2};\n' +
      '    vector<int>& alias = nums;\n    alias.push_back(3);\n    int total = 0;\n    for (int n : nums) total += n;\n' +
      '    cout << total << endl;\n}\n',
    6,
  ],
] as const) {
  test(`${lang} trace: the slider moves the line and shows the variables`, async ({ page }) => {
    const errors = watchForErrors(page);
    await openFresh(page);
    await setCode(page, lang, code);
    await page.getByText('Trace', { exact: true }).first().click();
    const text = await runAndWait(page);
    expect(text).toContain('6');
    const slider = page.getByRole('slider', { name: 'Trace step' });
    await expect(slider).toBeVisible();
    const max = Number(await slider.getAttribute('max'));
    expect(max).toBeGreaterThanOrEqual(4);
    // The last step: total is 6 and the two names point at one list.
    await slider.fill(String(max));
    await expect(page.locator('.mlide-trace-stack')).toContainText('total');
    await expect(page.locator('.mlide-trace-stack')).toContainText('6');
    await expect(page.locator('.mlide-heap-obj')).toHaveCount(1);
    // Step 0 marks the first statement's line in the editor.
    await slider.fill('0');
    await expect(page.locator('.cm-traceline')).toHaveCount(1);
    await expect(page.locator('.cm-line').nth(first - 1)).toHaveClass(/cm-traceline/);
    expect(errors).toEqual([]);
  });
}

test('a print flood is stopped at the output limit and the next run works', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'python', 'i = 0\nwhile True:\n    print(i)\n    i += 1\n');
  await page.getByRole('button', { name: /^Run/ }).click();
  await expect(page.locator('.mlide-output')).toContainText('Output limit reached', { timeout: 90_000 });
  await setCode(page, 'python', 'print("again")\n');
  expect(await runAndWait(page)).toContain('again');
  expect(errors).toEqual([]);
});

test('Python reads a very long Test Input in full, and none of it reaches the next run', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  const short = 'abcdefghi\n'.repeat(100_000);
  const long = `${'x'.repeat(100_000)}\nend\n`;
  await setCode(page, 'python', 'import sys\nprint(len(sys.stdin.read()))\n', short);
  expect(await runAndWait(page)).toBe('1000000\n');
  await setCode(page, 'python', 'print(len(input()), input())\n', long);
  expect(await runAndWait(page)).toContain('100000 end\n');
  // Leaves some unread, in Python's buffer and in the queue, and closes stdin.
  await setCode(page, 'python', 'import sys\nprint(sys.stdin.read(5))\nsys.stdin.close()\n', long);
  expect(await runAndWait(page)).toBe('xxxxx\n');
  await setCode(page, 'python', 'import sys\nprint(repr(input()), repr(sys.stdin.read()))\n', 'one\ntwo\n');
  expect(await runAndWait(page)).toContain("'one' 'two\\n'");
  expect(errors).toEqual([]);
});

test('code, input and kept files survive a reload; other files do not', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'python', 'print(open("k.txt").read())\n', 'some input\n');
  await page.evaluate(() => {
    const m = (window as unknown as { multicoder: { setFile(n: string, c: string, k?: boolean): void } }).multicoder;
    m.setFile('k.txt', 'kept', true);
    m.setFile('t.txt', 'temporary');
  });
  expect(await runAndWait(page)).toContain('kept');
  await page.reload();
  await page.waitForFunction(() => 'multicoder' in window);
  const state = await page.evaluate(async () => {
    const m = (window as unknown as { multicoder: { getLanguage(): string; getCode(): string; getInput(): string; getFiles(): { name: string }[] } }).multicoder;
    await new Promise((r) => setTimeout(r, 300));
    return { lang: m.getLanguage(), code: m.getCode(), input: m.getInput(), files: m.getFiles().map((f) => f.name) };
  });
  expect(state).toEqual({ lang: 'python', code: 'print(open("k.txt").read())\n', input: 'some input\n', files: ['k.txt'] });
  expect(errors).toEqual([]);
});
