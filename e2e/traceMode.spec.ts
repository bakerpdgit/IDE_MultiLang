/**
 * Post-Run Trace Mode: breakpoints set in the margin switch Trace on, the replay opens at the first
 * one reached, the floating toolbar steps over / into / out and continues, the Variables view shows
 * the chosen frame's locals, Exit gives the editor back, a stopped run is still replayed, and boxes
 * dragged in the diagram stay where they were put.
 */
import { expect, test, type Page } from '@playwright/test';
import { openFresh, runAndWait, setCode, watchForErrors } from './helpers';

type Handle = { getBreakpoints(): number[]; setBreakpoints(l: number[]): void; setTraceMaxSteps(n: number): void };

const toolbar = (page: Page) => page.getByRole('toolbar', { name: 'Post-Run Trace Mode' });
const tb = (page: Page, label: string) => toolbar(page).getByRole('button', { name: label, exact: true });
const traceLine = (page: Page) => page.locator('.cm-line.cm-traceline');
/** The line number the editor marks (1-based), read from the line's position among .cm-line. */
async function markedLine(page: Page): Promise<number> {
  await expect(traceLine(page)).toHaveCount(1);
  return page.evaluate(() => [...document.querySelectorAll('.cm-content .cm-line')].findIndex((l) => l.classList.contains('cm-traceline')) + 1);
}

async function clickLineNumber(page: Page, n: number) {
  await page.locator('.cm-lineNumbers .cm-gutterElement', { hasText: new RegExp(`^${n}$`) }).click();
}

// For each language: a loop calling a function, a breakpoint inside the function (line `bp`).
const programs = [
  ['python', 'def sq(n):\n    r = n * n\n    return r\n\ntotal = 0\nfor i in range(3):\n    total += sq(i)\nprint(total)\n', 2, 7],
  ['javascript', 'function sq(n) {\n  const r = n * n;\n  return r;\n}\nlet total = 0;\nfor (let i = 0; i < 3; i++) {\n  total += sq(i);\n}\nconsole.log(total);\n', 2, 7],
  ['java', 'public class Main {\n  static int sq(int n) {\n    int r = n * n;\n    return r;\n  }\n  public static void main(String[] a) {\n    int total = 0;\n    for (int i = 0; i < 3; i++) {\n      total += sq(i);\n    }\n    System.out.println(total);\n  }\n}\n', 3, 9],
  ['cpp', '#include <iostream>\nint sq(int n) {\n  int r = n * n;\n  return r;\n}\nint main() {\n  int total = 0;\n  for (int i = 0; i < 3; i++) {\n    total += sq(i);\n  }\n  std::cout << total << std::endl;\n}\n', 3, 9],
  ['csharp', 'using System;\nclass Program {\n  static int Sq(int n) {\n    int r = n * n;\n    return r;\n  }\n  static void Main() {\n    int total = 0;\n    for (int i = 0; i < 3; i++) {\n      total += Sq(i);\n    }\n    Console.WriteLine(total);\n  }\n}\n', 4, 11],
  ['vb', 'Module Program\n    Function Sq(n As Integer) As Integer\n        Dim r As Integer = n * n\n        Return r\n    End Function\n    Sub Main()\n        Dim total As Integer = 0\n        For i As Integer = 0 To 2\n            total += Sq(i)\n        Next\n        Console.WriteLine(total)\n    End Sub\nEnd Module\n', 3, 9],
] as const;

for (const [lang, code, bp, caller] of programs) {
  test(`${lang}: a breakpoint switches Trace on, and the replay steps like a debugger`, async ({ page }) => {
    const errors = watchForErrors(page);
    await openFresh(page);
    await setCode(page, lang, code);
    const traceSwitch = page.getByRole('switch').first();
    await expect(traceSwitch).not.toBeChecked();
    await clickLineNumber(page, bp);
    await expect(page.locator('.cm-bp-dot')).toHaveCount(1);
    await expect(traceSwitch).toBeChecked();

    const out = await runAndWait(page, 180_000);
    expect(out).toContain('5');
    await expect(toolbar(page)).toBeVisible();
    await expect(toolbar(page)).toContainText('Post-Run Trace Mode');
    // Opens at the breakpoint, with n = 0 (the first call).
    expect(await markedLine(page)).toBe(bp);
    // Continue: the breakpoint again, on the next call.
    await tb(page, 'Continue').click();
    expect(await markedLine(page)).toBe(bp);
    // Step out: back in the caller, in its loop (where it lands depends on how the language steps a loop).
    await tb(page, 'Step out').click();
    const back = await markedLine(page);
    expect(back).toBeGreaterThanOrEqual(caller - 1);
    expect(back).toBeLessThanOrEqual(caller + 1);
    // Variables: the locals of the running function.
    await page.getByRole('tab', { name: 'Variables' }).click();
    await expect(page.locator('.mlide-insp')).toBeVisible();
    await tb(page, 'Continue').click();
    expect(await markedLine(page)).toBe(bp);
    await expect(page.getByRole('tree', { name: 'Local variables' })).toContainText(/n\s*=\s*2/);
    // Exit: back to editing, no line, no toolbar.
    await tb(page, 'Exit').click();
    await expect(toolbar(page)).toBeHidden();
    await expect(traceLine(page)).toHaveCount(0);
    await expect(page.locator('.cm-content')).toHaveAttribute('contenteditable', 'true');
    // The breakpoint stays.
    await expect(page.locator('.cm-bp-dot')).toHaveCount(1);
    expect(errors).toEqual([]);
  });
}

test('a stopped endless loop is still replayed, and says why it ended', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  // One traced line per few milliseconds, so Stop comes long before the step limit.
  await setCode(page, 'python', 'i = 0\nwhile True:\n    i += sum(range(300000))\n');
  await page.getByText('Trace', { exact: true }).first().click();
  await page.getByRole('button', { name: /^Run/ }).click();
  await expect(page.locator('.mlide-status')).toContainText(/Running/, { timeout: 60_000 });
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: /^Stop/ }).click();
  await expect(page.locator('.mlide-status')).toHaveText(/^Stopped: you pressed Stop/);
  await expect(toolbar(page)).toBeVisible();
  await tb(page, 'Last step').click();
  await expect(toolbar(page)).toContainText('The run ended here: Stopped: you pressed Stop');
  // Esc leaves trace mode.
  await page.getByRole('slider', { name: 'Trace step' }).focus();
  await page.keyboard.press('Escape');
  await expect(toolbar(page)).toBeHidden();
  expect(errors).toEqual([]);
});

test('an error is kept in full on the Errors tab, whichever trace step is shown', async ({ page }) => {
  // Narrow enough that a trace toolbar over the top row would cover "(see errors)".
  await page.setViewportSize({ width: 1100, height: 720 });
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'python', 'x = 103\nresults = []\nwhile x > 100:\n    z = [x, x, 2 * x]\n    results.append()\n    x -= 1\n');
  await page.evaluate(() => (window as unknown as { multicoder: Handle }).multicoder.setBreakpoints([5]));
  await runAndWait(page);
  await expect(toolbar(page)).toBeVisible();
  // The replay opens at the breakpoint, before the error: the Errors tab still has all of it.
  await expect(page.locator('.mlide-status-more')).toHaveText('(see errors)');
  await page.locator('.mlide-status-more').click();
  await expect(page.getByRole('tab', { name: 'Errors' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.mlide-errors')).toContainText('TypeError: list.append() takes exactly one argument (0 given)');
  await tb(page, 'Last step').click();
  await tb(page, 'First step').click();
  await expect(page.locator('.mlide-errors')).toContainText('Traceback');
  // A run without an error has no Errors tab.
  await tb(page, 'Exit').click();
  await setCode(page, 'python', 'print(1)\n');
  await runAndWait(page);
  await expect(page.getByRole('tab', { name: 'Errors' })).toBeHidden();
  expect(errors).toEqual([]);
});

test('more steps can be recorded when the setting allows', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await page.evaluate(() => (window as unknown as { multicoder: Handle }).multicoder.setTraceMaxSteps(20_000));
  await setCode(page, 'python', 't = 0\nfor i in range(6000):\n    t += i\nprint(t)\n');
  await page.getByText('Trace', { exact: true }).first().click();
  const out = await runAndWait(page);
  expect(out).toContain('17997000');
  const max = Number(await page.getByRole('slider', { name: 'Trace step' }).getAttribute('max'));
  expect(max).toBeGreaterThan(12_000);
  expect(errors).toEqual([]);
});

test('a dragged object stays where it was put while stepping, until Tidy', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'python', 'a = [1]\nb = {"k": a}\na.append(2)\nb["j"] = 3\nprint(a, b)\n');
  await page.getByText('Trace', { exact: true }).first().click();
  await runAndWait(page);
  await tb(page, 'Last step').click();
  const list = page.locator('.mlide-heap-obj', { has: page.locator('.mlide-heap-type', { hasText: /^list$/ }) });
  await expect(list).toHaveCount(1);
  const before = await list.boundingBox();
  const title = list.locator('.mlide-heap-type');
  const t = (await title.boundingBox())!;
  await page.mouse.move(t.x + 5, t.y + 5);
  await page.mouse.down();
  await page.mouse.move(t.x + 65, t.y + 125, { steps: 5 });
  await page.mouse.up();
  const moved = (await list.boundingBox())!;
  expect(moved.y - before!.y).toBeGreaterThan(100);
  await tb(page, 'Step back').click();
  const after = (await list.boundingBox())!;
  expect(Math.abs(after.y - moved.y)).toBeLessThan(2);
  await page.getByRole('button', { name: 'Tidy' }).click();
  expect(Math.abs((await list.boundingBox())!.y - before!.y)).toBeLessThan(2);
  expect(errors).toEqual([]);
});
