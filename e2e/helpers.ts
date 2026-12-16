import { expect, type Page } from '@playwright/test';

/** Fails the test on any page error or console error, except those listed. */
export function watchForErrors(page: Page, ignore: RegExp[] = []): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if ((m.type() === 'error' || m.type() === 'warning') && !ignore.some((r) => r.test(m.text()))) errors.push(`${m.type()}: ${m.text()}`);
  });
  return errors;
}

export async function openFresh(page: Page): Promise<void> {
  await page.goto('/');
  // Each test starts from nothing saved.
  await page.evaluate(async () => {
    localStorage.clear();
    await new Promise<void>((resolve) => {
      const r = indexedDB.deleteDatabase('ide-multilang');
      r.onsuccess = r.onerror = r.onblocked = () => resolve();
    });
  });
  await page.reload();
  await page.waitForFunction(() => 'multicoder' in window);
}

/** Puts code in the editor through the IDE's own API (typing would auto-close brackets). */
export async function setCode(page: Page, lang: string, code: string, input = ''): Promise<void> {
  await page.evaluate(
    async ([l, c, i]) => {
      const m = (window as unknown as { multicoder: { setLanguage(l: string): Promise<void>; setCode(c: string): void; setInput(i: string): void } }).multicoder;
      await m.setLanguage(l);
      m.setCode(c);
      m.setInput(i);
    },
    [lang, code, input] as const,
  );
}

export const output = (page: Page) => page.locator('.mlide-output');

export async function runAndWait(page: Page, timeout = 90_000): Promise<string> {
  await page.getByRole('button', { name: /^Run/ }).click();
  // The status says how the run ended. (After a traced run the output pane shows the output as it
  // stood at the trace step on screen, so it cannot be waited on.)
  await expect(page.locator('.mlide-status')).toHaveText(/^(Finished|Error|Did not compile|The program ended|Ended|Stopped|The runtime failed)/, { timeout });
  return (await page.evaluate(() => (window as unknown as { multicoder: { getOutput(): string } }).multicoder.getOutput())).replace(/\r/g, '');
}
