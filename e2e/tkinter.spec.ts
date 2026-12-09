import { expect, test } from '@playwright/test';
import { openFresh, runAndWait, setCode, watchForErrors } from './helpers';

const status = (page: import('@playwright/test').Page) => page.locator('.mlide-status');

test('a turtle drawing appears in the Window pane, with textinput read from the Test Input', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(
    page,
    'python',
    'import turtle\ns = turtle.Screen()\nname = s.textinput("Name", "Your name?")\nt = turtle.Turtle()\nt.speed(0)\nfor i in range(4):\n    t.forward(100)\n    t.left(90)\nt.write("Hi " + name)\nprint(t.pos())\nturtle.done()\n',
    'Ada',
  );
  const text = await runAndWait(page);
  expect(text).toContain('[Name] Your name? Ada');
  expect(text).toMatch(/\(-?0\.00,-?0\.00\)/); // back where it started (CPython prints -0.00 too)
  await expect(page.locator('.mlide-tk')).toBeVisible();
  await expect(page.locator('.tkx-titletext')).toHaveText(/Python Turtle Graphics/);
  await expect(page.locator('.mlide-tk-host svg text')).toHaveText('Hi Ada');
  // The next run with no window empties the pane and hides it.
  await setCode(page, 'python', 'print("plain")\n');
  expect(await runAndWait(page)).toContain('plain');
  await expect(page.locator('.mlide-tk')).toBeHidden();
  expect(errors).toEqual([]);
});

test('keys reach a turtle after the program ends, and Stop ends it', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'python', 'import turtle\ns = turtle.Screen()\nt = turtle.Turtle()\ndef up():\n    t.forward(10)\n    print("up", t.xcor())\ns.onkey(up, "Up")\ns.listen()\nturtle.done()\n');
  await page.getByRole('button', { name: /^Run/ }).click();
  await expect(status(page)).toHaveText(/waiting for clicks and keys/, { timeout: 90_000 });
  await page.locator('.mlide-tk-host svg').first().click();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('.mlide-output')).toContainText('up 20.0');
  await page.getByRole('button', { name: /^Stop/ }).click();
  await expect(status(page)).toHaveText(/^Stopped/);
  expect(errors).toEqual([]);
});

test('a tkinter button runs its command, and closing the window ends the run', async ({ page }) => {
  const errors = watchForErrors(page);
  await openFresh(page);
  await setCode(page, 'python', 'import tkinter as tk\nroot = tk.Tk()\nroot.title("Clicker")\ndef hit():\n    print("hit")\ntk.Button(root, text="Press me", command=hit).pack(padx=20, pady=20)\nroot.mainloop()\n');
  await page.getByRole('button', { name: /^Run/ }).click();
  await expect(status(page)).toHaveText(/waiting for clicks and keys/, { timeout: 90_000 });
  await page.locator('.tkx-button', { hasText: 'Press me' }).click();
  await expect(page.locator('.mlide-output')).toContainText('hit');
  await page.locator('.tkx-close').click();
  await expect(status(page)).toHaveText(/^Finished/);
  await expect(page.locator('.mlide-tk')).toBeHidden();
  expect(errors).toEqual([]);
});
