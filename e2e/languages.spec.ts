import { expect, test } from '@playwright/test';
import { openFresh, runAndWait, setCode, watchForErrors } from './helpers';

/**
 * Every language, end to end through the real runtime: read two lines of input, read data.txt,
 * write out.txt; then a compile error; then an endless loop that Stop must end, and a run after it.
 */
interface Case {
  lang: string;
  program: string;
  broken: string;
  /** The line the compile error is reported on. */
  errorLine: number;
  forever: string;
}

const CASES: Case[] = [
  {
    lang: 'python',
    program: `name = input()
a, b = map(int, input().split())
print(f"Hello {name}, {a + b}")
with open("data.txt") as f:
    print([line.strip() for line in f])
with open("out.txt", "w") as f:
    f.write("written\\n")`,
    broken: 'print("ok")\nprint(1 +)\n',
    errorLine: 2,
    forever: 'while True:\n    pass\n',
  },
  {
    lang: 'javascript',
    program: `const fs = require('fs');
const [name, nums] = fs.readFileSync(0, 'utf8').trim().split('\\n');
const [a, b] = nums.split(' ').map(Number);
console.log(\`Hello \${name}, \${a + b}\`);
console.log(fs.readFileSync('data.txt', 'utf8').trim().split('\\n'));
fs.writeFileSync('out.txt', 'written\\n');`,
    broken: 'console.log("ok");\nlet x = ;\n',
    errorLine: 2,
    forever: 'while (true) {}\n',
  },
  {
    lang: 'java',
    program: `import java.util.*;
import java.io.*;
public class Main {
  public static void main(String[] args) throws IOException {
    Scanner in = new Scanner(System.in);
    String name = in.nextLine();
    int a = in.nextInt(), b = in.nextInt();
    System.out.println("Hello " + name + ", " + (a + b));
    BufferedReader r = new BufferedReader(new FileReader("data.txt"));
    List<String> lines = new ArrayList<>();
    for (String l; (l = r.readLine()) != null; ) lines.add(l);
    System.out.println(lines);
    try (PrintWriter w = new PrintWriter(new FileWriter("out.txt"))) { w.println("written"); }
  }
}`,
    broken: 'public class Main {\n  public static void main(String[] a) {\n    int x = "s";\n  }\n}\n',
    errorLine: 3,
    forever: 'public class Main { public static void main(String[] a) { while (true) {} } }\n',
  },
  {
    lang: 'cpp',
    program: `#include <iostream>
#include <fstream>
#include <string>
using namespace std;
int main() {
  string name; getline(cin, name);
  int a, b; cin >> a >> b;
  cout << "Hello " << name << ", " << a + b << endl;
  ifstream in("data.txt"); string line; cout << "[";
  bool first = true;
  while (getline(in, line)) { cout << (first ? "" : ", ") << line; first = false; }
  cout << "]" << endl;
  ofstream out("out.txt"); out << "written\\n";
}`,
    broken: '#include <iostream>\nint main() {\n  int x = "s";\n}\n',
    errorLine: 3,
    forever: 'int main() { volatile int x = 0; while (true) { x++; } }\n',
  },
  {
    lang: 'csharp',
    program: `using System;
using System.IO;
var name = Console.ReadLine();
var p = Console.ReadLine()!.Split(' ');
Console.WriteLine($"Hello {name}, {int.Parse(p[0]) + int.Parse(p[1])}");
Console.WriteLine("[" + string.Join(", ", File.ReadAllLines("data.txt")) + "]");
File.WriteAllText("out.txt", "written\\n");`,
    broken: 'using System;\nConsole.WriteLine("ok");\nint x = "s";\n',
    errorLine: 3,
    forever: 'while (true) { }\n',
  },
  {
    lang: 'vb',
    program: `Imports System.IO
Module Program
    Sub Main()
        Dim name As String = Console.ReadLine()
        Dim p() As String = Console.ReadLine().Split(" "c)
        Console.WriteLine("Hello " & name & ", " & (CInt(p(0)) + CInt(p(1))))
        Console.WriteLine("[" & String.Join(", ", File.ReadAllLines("data.txt")) & "]")
        File.WriteAllText("out.txt", "written" & vbLf)
    End Sub
End Module`,
    broken: 'Module Program\n    Sub Main()\n        Dim x As Integer = Foo()\n    End Sub\nEnd Module\n',
    errorLine: 3,
    forever: 'Module Program\n    Sub Main()\n        Do\n        Loop\n    End Sub\nEnd Module\n',
  },
];

for (const c of CASES) {
  test.describe(c.lang, () => {
    test('reads input and data files, writes a file, reports a compile error, and stops', async ({ page }) => {
      test.setTimeout(240_000);
      const errors = watchForErrors(page);
      await openFresh(page);
      await setCode(page, c.lang, c.program, 'Ann\n3 4\n');
      await page.evaluate(() => (window as unknown as { multicoder: { setFile(n: string, c: string): void } }).multicoder.setFile('data.txt', 'one\ntwo\n'));

      const text = await runAndWait(page, 180_000);
      expect(text).toContain('Hello Ann, 7');
      expect(text).toMatch(/\[ ?'?one'?, '?two'? ?\]/);
      await expect(page.locator('.mlide-status')).toHaveText(/^Finished/);
      // out.txt appears in the Data files panel, marked new.
      await page.getByTitle('Show the data files panel').click();
      await expect(page.locator('.mlide-file-name', { hasText: 'out.txt' })).toBeVisible();
      const files = await page.evaluate(() =>
        (window as unknown as { multicoder: { getFiles(): { name: string; text?: string }[] } }).multicoder.getFiles().map((f) => [f.name, f.text]),
      );
      expect(files).toContainEqual(['out.txt', 'written\n']);

      await setCode(page, c.lang, c.broken);
      await runAndWait(page);
      await expect(page.locator('.mlide-status')).toHaveText(/^(Did not compile|Error)/);
      await expect(page.locator('.cm-lintRange-error').first()).toBeVisible();
      const marked = await page.locator('.cm-line').nth(c.errorLine - 1).locator('.cm-lintRange-error').count();
      expect(marked).toBeGreaterThan(0);

      await setCode(page, c.lang, c.forever);
      await page.getByRole('button', { name: /^Run/ }).click();
      await expect(page.locator('.mlide-status')).toContainText(/Running/, { timeout: 60_000 });
      await page.waitForTimeout(500);
      await page.getByRole('button', { name: /^Stop/ }).click();
      await expect(page.locator('.mlide-output')).toContainText('[Stopped: you pressed Stop');

      await setCode(page, c.lang, c.program, 'Bo\n1 1\n');
      const again = await runAndWait(page, 120_000);
      expect(again).toContain('Hello Bo, 2');
      expect(errors).toEqual([]);
    });
  });
}
