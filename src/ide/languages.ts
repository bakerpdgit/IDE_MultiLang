/**
 * The languages, their starter programs, their editor modes and the worker that runs each.
 * Adding a language is an entry here plus a worker that speaks runner/protocol.ts.
 */
import type { Extension } from '@codemirror/state';
import { StreamLanguage } from '@codemirror/language';
import { python } from '@codemirror/lang-python';
import { javascript } from '@codemirror/lang-javascript';
import { java } from '@codemirror/lang-java';
import { cpp } from '@codemirror/lang-cpp';
import { csharp } from '@codemirror/legacy-modes/mode/clike';
import { vb } from '@codemirror/legacy-modes/mode/vb';
import type { LangId } from './runner/protocol';
import pythonWorkerUrl from '../workers/python.worker.ts?worker&url';
import jsWorkerUrl from '../workers/js.worker.ts?worker&url';
import javaWorkerUrl from '../workers/java.worker.ts?worker&url';
import dotnetWorkerUrl from '../workers/dotnet.worker.ts?worker&url';
import cppWorkerUrl from '../workers/cpp.worker.ts?worker&url';
import { startWorker } from './runner/startWorker';

export type Family = 'python' | 'js' | 'java' | 'cpp' | 'dotnet';

export interface Language {
  id: LangId;
  label: string;
  /** What the program is called in messages (main.py, Main.java...). */
  fileName: string;
  family: Family;
  /** The editor's indent unit. */
  indent: string;
  editor: () => Extension;
  starter: string;
  /** A variable trace can be recorded for this language. */
  trace: boolean;
}

export const LANGUAGES: Language[] = [
  {
    id: 'python',
    label: 'Python 3.13',
    fileName: 'main.py',
    family: 'python',
    indent: '    ',
    editor: () => python(),
    trace: true,
    starter: `name = input("What is your name? ")
print(f"Hello, {name}!")
`,
  },
  {
    id: 'javascript',
    label: 'JavaScript (Node-style)',
    fileName: 'main.js',
    family: 'js',
    indent: '  ',
    editor: () => javascript(),
    trace: true,
    starter: `const lines = require('fs').readFileSync(0, 'utf8').split('\\n');
const name = lines[0];
console.log(\`Hello, \${name}!\`);
`,
  },
  {
    id: 'java',
    label: 'Java 21',
    fileName: 'Main.java',
    family: 'java',
    indent: '    ',
    editor: () => java(),
    trace: false,
    starter: `import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        String name = in.nextLine();
        System.out.println("Hello, " + name + "!");
    }
}
`,
  },
  {
    id: 'cpp',
    label: 'C++ (Clang)',
    fileName: 'main.cpp',
    family: 'cpp',
    indent: '    ',
    editor: () => cpp(),
    trace: false,
    starter: `#include <iostream>
#include <string>
using namespace std;

int main() {
    string name;
    getline(cin, name);
    cout << "Hello, " << name << "!" << endl;
    return 0;
}
`,
  },
  {
    id: 'csharp',
    label: 'C# 12 (.NET)',
    fileName: 'Program.cs',
    family: 'dotnet',
    indent: '    ',
    editor: () => StreamLanguage.define(csharp),
    trace: false,
    starter: `using System;

class Program
{
    static void Main()
    {
        string name = Console.ReadLine();
        Console.WriteLine($"Hello, {name}!");
    }
}
`,
  },
  {
    id: 'vb',
    label: 'Visual Basic (.NET)',
    fileName: 'Program.vb',
    family: 'dotnet',
    indent: '    ',
    editor: () => StreamLanguage.define(vb),
    trace: false,
    starter: `Module Program
    Sub Main()
        Dim name As String = Console.ReadLine()
        Console.WriteLine("Hello, " & name & "!")
    End Sub
End Module
`,
  },
];

export const DEFAULT_INPUT = 'World';

export function language(id: string): Language {
  return LANGUAGES.find((l) => l.id === id) ?? LANGUAGES[0]!;
}

const WORKER_URLS: Record<Family, string> = {
  python: pythonWorkerUrl,
  js: jsWorkerUrl,
  java: javaWorkerUrl,
  dotnet: dotnetWorkerUrl,
  cpp: cppWorkerUrl,
};

export const WORKERS: Record<Family, { create: () => Worker; singleUse?: boolean }> = {
  python: { create: () => startWorker(WORKER_URLS.python) },
  // A fresh JavaScript realm for every run: a program can change any global it likes.
  js: { create: () => startWorker(WORKER_URLS.js), singleUse: true },
  java: { create: () => startWorker(WORKER_URLS.java) },
  dotnet: { create: () => startWorker(WORKER_URLS.dotnet) },
  cpp: { create: () => startWorker(WORKER_URLS.cpp) },
};
