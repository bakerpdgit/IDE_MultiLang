import { expect, test } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

/**
 * The built embed bundle, mounted by a page on another origin. Both origins are served by the test
 * itself (page.route), the bundle's straight out of dist/, with the CORS header the real site sends
 * from public/_headers. Needs `npm run build` first.
 */
const DIST = join(import.meta.dirname, '..', 'dist');
const SITE = 'https://multicoder.test/';
const HOST = 'https://school.test/';
const TYPES: Record<string, string> = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.html': 'text/html', '.zip': 'application/zip' };

test('the embed bundle runs Python and Java from another site', async ({ page }) => {
  test.skip(!existsSync(join(DIST, 'embed', 'multicoder.js')), 'run `npm run build` first');
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.route(`${SITE}**`, async (route) => {
    const path = join(DIST, decodeURIComponent(new URL(route.request().url()).pathname));
    if (!existsSync(path)) return route.fulfill({ status: 404, body: 'not found', headers: { 'Access-Control-Allow-Origin': '*' } });
    await route.fulfill({ body: readFileSync(path), headers: { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream', 'Access-Control-Allow-Origin': '*' } });
  });
  await page.route(`${HOST}**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><head><link rel="stylesheet" href="${SITE}embed/multicoder.css"></head>
<body><div id="ide" style="height:600px"></div>
<script type="module">
  import { mountIDE } from '${SITE}embed/multicoder.js';
  window.ide = mountIDE(document.getElementById('ide'), { problemId: 'embed-test', languages: ['python', 'java'], persist: false, input: '20\\n22\\n', echo: false });
</script></body></html>`,
    }),
  );

  await page.goto(HOST);
  await page.waitForFunction(() => 'ide' in window);
  await expect(page.getByRole('combobox', { name: 'Language' }).locator('option')).toHaveCount(2);
  const py = await page.evaluate(async () => {
    const ide = (window as unknown as { ide: { setLanguage(l: string): Promise<void>; setCode(c: string): void; run(): Promise<{ exitCode: number; output: string; stdout: string }> } }).ide;
    await ide.setLanguage('python');
    ide.setCode('print(int(input()) + int(input()))\n');
    return ide.run();
  });
  expect(py.output).toContain('42');
  // stdout is the printed output alone: no echoed input, no "[Finished in …]".
  expect(py.stdout).toBe('42\n');
  // echo: false turns the Echo input switch off, whatever was saved.
  await expect(page.getByRole('switch', { name: 'Echo input' })).not.toBeChecked();
  // turtle loads the tkinter chunk in the worker, from the bundle's own site, and draws in the page.
  const turtle = await page.evaluate(async () => {
    const ide = (window as unknown as { ide: { setCode(c: string): void; run(): Promise<{ exitCode: number; output: string }> } }).ide;
    ide.setCode('import turtle\nt = turtle.Turtle()\nt.circle(40)\nprint("drawn")\n');
    return ide.run();
  });
  expect(turtle.output).toContain('drawn');
  await expect(page.locator('.tkx-titletext')).toHaveText(/Python Turtle Graphics/);
  await expect(page.locator('.tkx-window')).toHaveCSS('position', 'relative'); // tk.css came with the bundle
  // Python's suggestions: the completion worker and Jedi's wheels, from the bundle's own site.
  await page.evaluate(() => (window as unknown as { ide: { setCode(c: string): void } }).ide.setCode('import math\n'));
  await expect(async () => {
    await page.keyboard.press('Escape');
    await page.locator('.cm-content').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('math.sq');
    try {
      await expect(page.locator('.cm-tooltip-autocomplete').getByRole('option', { name: 'sqrt' })).toBeVisible({ timeout: 3000 });
    } catch (e) {
      for (let i = 0; i < 'math.sq'.length; i++) await page.keyboard.press('Backspace');
      throw e;
    }
  }).toPass({ timeout: 90_000 });
  await page.keyboard.press('Escape');
  const java = await page.evaluate(async () => {
    const ide = (window as unknown as { ide: { setLanguage(l: string): Promise<void>; setCode(c: string): void; run(): Promise<{ exitCode: number; output: string }> } }).ide;
    await ide.setLanguage('java');
    ide.setCode('import java.util.*;\npublic class Main { public static void main(String[] a) { Scanner s = new Scanner(System.in); System.out.println(s.nextInt() * s.nextInt()); } }\n');
    return ide.run();
  });
  expect(java.output).toContain('440');
  // Java's trace loads tree-sitter in the worker, from the bundle's own site.
  await page.getByText('Trace', { exact: true }).first().click();
  const traced = await page.evaluate(() => (window as unknown as { ide: { run(): Promise<{ exitCode: number; output: string }> } }).ide.run());
  expect(traced.output).not.toContain('could not');
  const slider = page.getByRole('slider', { name: 'Trace step' });
  await expect(slider).toBeVisible();
  expect(Number(await slider.getAttribute('max'))).toBeGreaterThanOrEqual(1);
  expect(errors).toEqual([]);
});
