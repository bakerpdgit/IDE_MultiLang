using System.Text.Json;

namespace DotNetCoder.Tests;

/// <summary>
/// Traced runs (TraceRewriter + TraceRecorder): the program still behaves as written, and the
/// recording says what src/ide/trace/format.ts promises.
/// </summary>
internal static partial class Harness
{
    private sealed record Traced(string Out, string Err, JsonElement Result, JsonElement[] Steps)
    {
        public JsonElement Trace => Result.GetProperty("trace");
        public bool HasTrace => Result.TryGetProperty("trace", out _);
        public string? Note => Result.TryGetProperty("traceNote", out var n) ? n.GetString() : null;
    }

    private static Traced? TraceRun(string name, string language, string code, int max = 5000, string[]? stdin = null, int[]? breakpoints = null)
    {
        Runner.SetTrace(max, JsonSerializer.Serialize(breakpoints ?? []));
        try
        {
            var path = language == "vb" ? "/Program.vb" : "/Program.cs";
            var (success, diagnostics, doc) = Compile(language, [(path, code)], stdin ?? []);
            using (doc)
            {
                if (!success) { Fail(name, $"compilation failed: {diagnostics}"); return null; }
            }
            using var result = JsonDocument.Parse(Runner.Run("[]"));
            return new Traced(Host.Out.ToString(), Host.Err.ToString(), result.RootElement.Clone(), Host.TraceSteps_.ToArray());
        }
        finally
        {
            Runner.SetTrace(0);
        }
    }

    private static IEnumerable<(string Func, Dictionary<string, JsonElement> Vars)> Frames(JsonElement step) =>
        step.GetProperty("frames").EnumerateArray().Select(f => (
            f.GetProperty("func").GetString()!,
            f.GetProperty("vars").EnumerateArray().ToDictionary(v => v[0].GetString()!, v => v[1])));

    /// <summary>A variable's value as shown ("6", "\"hi\""), or "#id" for a reference.</summary>
    private static string? Note(JsonElement step) => step.TryGetProperty("note", out var n) ? n.GetString() : null;

    private static string Shown(JsonElement value) =>
        value.GetProperty("k").GetString() == "r" ? "#" + value.GetProperty("id").GetInt32() : value.GetProperty("v").GetString()!;

    private static bool AnyStep(Traced t, Func<JsonElement, bool> test) => t.Steps.Any(test);

    private static void Check(string name, Traced? t, params (string What, Func<Traced, bool> Test)[] checks)
    {
        if (t is null) return;
        foreach (var (what, test) in checks)
        {
            bool ok;
            try
            {
                ok = test(t);
            }
            catch (Exception ex)
            {
                Fail(name, $"{what}: threw {ex.GetType().Name}: {ex.Message}");
                return;
            }
            if (!ok)
            {
                var trace = t.HasTrace ? t.Trace.GetRawText() : "(no trace)";
                Fail(name, $"{what}. out={Q(t.Out)} err={Q(t.Err)} note={t.Note} trace={Trunc(trace)}");
                return;
            }
        }
        Pass(name, $"{(t.HasTrace ? t.Steps.Length : 0)} steps");
    }

    private static void TraceCases()
    {
        const string classic = """
            using System;
            using System.Collections.Generic;
            class Program
            {
                static int Fact(int n) => n <= 1 ? 1 : n * Fact(n - 1);
                static void Main()
                {
                    var nums = new List<int> { 1, 2 };
                    var alias = nums;
                    alias.Add(3);
                    int total = 0;
                    foreach (var x in nums) total += x;
                    Console.WriteLine(total);
                    Console.WriteLine(Fact(3));
                }
            }
            """;
        Check("C# trace: lines, variables, shared objects, calls and returns",
            TraceRun("C# trace", "csharp", classic),
            ("output is unchanged", t => t.Out == "6\n6\n" && t.Note is null),
            ("the first step is Main's first line", t => t.Steps[0].GetProperty("line").GetInt32() == 8 && Frames(t.Steps[0]).Single().Func == "Main"),
            ("total reaches 6", t => AnyStep(t, s => Frames(s).Any(f => f.Vars.TryGetValue("total", out var v) && Shown(v) == "6"))),
            ("nums and alias are one List<int>", t => AnyStep(t, s =>
            {
                var vars = Frames(s).Last().Vars;
                if (!vars.TryGetValue("nums", out var a) || !vars.TryGetValue("alias", out var b) || Shown(a) != Shown(b)) return false;
                var obj = s.GetProperty("heap").GetProperty(a.GetProperty("id").GetInt32().ToString());
                return obj.GetProperty("t").GetString() == "List<int>" && obj.GetProperty("items").GetArrayLength() == 3;
            })),
            ("a variable is not shown before it is assigned", t => !Frames(t.Steps[0]).Single().Vars.ContainsKey("nums")),
            ("recursion shows Main > Fact > Fact > Fact", t => AnyStep(t, s => string.Join(">", Frames(s).Select(f => f.Func)) == "Main>Fact>Fact>Fact")),
            ("Fact(3) returns 6", t => AnyStep(t, s => s.GetProperty("event").GetString() == "return" && Note(s) == "returns 6")),
            ("Main ends on its closing line, after all its output", t => t.Steps.Last() is var end && end.GetProperty("line").GetInt32() == 15
                && end.GetProperty("event").GetString() == "return" && Shown(Frames(end).Single().Vars["total"]) == "6"),
            ("out counts the output so far", t => t.Steps.Last().GetProperty("out").GetInt32() == 4 && t.Steps.Select(s => s.GetProperty("out").GetInt32()).Zip(t.Steps.Skip(1).Select(s => s.GetProperty("out").GetInt32())).All(p => p.First <= p.Second)));

        Check("C# trace: top-level statements and an embedded if",
            TraceRun("C# top-level trace", "csharp", "int a = 5;\nif (a > 3)\n    a++;\nConsole.WriteLine(a);\n"),
            ("output is unchanged", t => t.Out == "6\n"),
            ("lines 1, 2, 3 and 4 are steps", t => new[] { 1, 2, 3, 4 }.All(l => t.Steps.Any(s => s.GetProperty("line").GetInt32() == l))),
            ("a is 6 on line 4", t => AnyStep(t, s => s.GetProperty("line").GetInt32() == 4 && Shown(Frames(s).Last().Vars["a"]) == "6")),
            ("args is not shown", t => !t.Steps.Any(s => Frames(s).Any(f => f.Vars.ContainsKey("args")))),
            ("the program ends on its last line, after it has run", t => t.Steps.Last() is var end && end.GetProperty("line").GetInt32() == 4
                && Note(end) == "end" && end.GetProperty("out").GetInt32() == 2 && Shown(Frames(end).Single().Vars["a"]) == "6"));

        Check("C# trace: a function with no value to return ends on a return step",
            TraceRun("C# void trace", "csharp", """
                int total = 0;
                Bump(-1);
                Bump(2);
                Note("x");
                Console.WriteLine(total);
                static void Note(string s) => Console.Write(s);
                void Bump(int by)
                {
                    if (by < 0) return;
                    int next = total + by;
                    total = next;
                    void Unused() { }
                }
                """),
            ("output is unchanged and it was traced", t => t.Out == "x2\n" && t.Note is null && t.HasTrace),
            ("return; and the end of Bump are return steps, with next as it was left", t =>
            {
                var ends = t.Steps.Where(s => s.GetProperty("event").GetString() == "return" && Frames(s).Last().Func == "Bump").ToArray();
                return ends.Length == 2 && ends[0].GetProperty("line").GetInt32() == 9 && ends[1].GetProperty("line").GetInt32() == 13
                    && Shown(Frames(ends[1]).Last().Vars["next"]) == "2";
            }),
            ("an expression-bodied void method returns after its line", t => AnyStep(t, s => s.GetProperty("event").GetString() == "return" && Frames(s).Last().Func == "Note" && s.GetProperty("out").GetInt32() == 1)),
            ("the program ends after its last line", t => Note(t.Steps.Last()) == "end" && t.Steps.Last().GetProperty("line").GetInt32() == 5 && t.Steps.Last().GetProperty("out").GetInt32() == 3));

        Check("C# trace: a class's fields and this",
            TraceRun("C# class trace", "csharp", """
                var c = new Counter("c");
                c.Inc();
                c.Inc();
                Console.WriteLine(c.Value);
                class Counter
                {
                    private int count;
                    public string Name { get; }
                    public Counter(string name) => Name = name;
                    public int Value => count;
                    public void Inc() => count++;
                }
                """),
            ("output is unchanged", t => t.Out == "2\n" && t.Note is null),
            ("Inc's frame shows this, with count and Name", t => AnyStep(t, s =>
            {
                var top = Frames(s).Last();
                if (top.Func != "Inc" || !top.Vars.TryGetValue("this", out var self)) return false;
                var attrs = s.GetProperty("heap").GetProperty(self.GetProperty("id").GetInt32().ToString()).GetProperty("attrs")
                    .EnumerateArray().Select(a => a[0].GetString()).ToArray();
                return attrs.Contains("count") && attrs.Contains("Name");
            })),
            ("the constructor is a frame", t => AnyStep(t, s => Frames(s).Any(f => f.Func == "new Counter"))));

        Check("C# trace: lambdas, iterators, ref/out parameters and spans still compile",
            TraceRun("C# awkward trace", "csharp", """
                using System.Linq;
                var squares = Enumerable.Range(1, 3).Select(x => { var y = x * x; return y; }).ToList();
                foreach (var v in Gen()) Console.Write(v);
                Span<int> s = stackalloc int[2];
                int p = 1, q = 2;
                Swap(ref p, ref q);
                TryHalf(8, out var h);
                Console.WriteLine($" {squares.Sum()} {p}{q}{h}{s.Length}");
                static IEnumerable<int> Gen() { yield return 1; yield return 2; }
                static void Swap(ref int a, ref int b) { (a, b) = (b, a); }
                static bool TryHalf(int n, out int half) { if (n % 2 != 0) { half = 0; return false; } half = n / 2; return true; }
                """),
            ("output is unchanged and it was traced", t => t.Out == "12 14 2142\n" && t.Note is null && t.HasTrace),
            ("the lambda is a frame", t => AnyStep(t, s => Frames(s).Any(f => f.Func == "lambda" && f.Vars.ContainsKey("x")))),
            ("the span is left out", t => !t.Steps.Any(s => Frames(s).Any(f => f.Vars.ContainsKey("s")))));

        Check("C# trace: an endless loop is stopped at the step limit",
            TraceRun("C# trace limit", "csharp", "int i = 0;\nwhile (true)\n{\n    try { i++; } catch (Exception) { }\n}\n", max: 50),
            ("the run reports traceStopped, not an error", t => t.Result.GetProperty("traceStopped").GetBoolean() && t.Result.GetProperty("error").ValueKind == JsonValueKind.Null && t.Result.GetProperty("exitCode").GetInt32() == 0),
            ("the trace is full and marked truncated", t => t.Steps.Length == 50 && t.Trace.GetProperty("truncated").GetBoolean()));

        Check("C# trace: an uncaught exception ends the trace",
            TraceRun("C# trace exception", "csharp", "Console.WriteLine(\"before\");\nthrow new InvalidOperationException(\"boom\");\n"),
            ("the error is still reported", t => t.Result.GetProperty("exitCode").GetInt32() == 134 && t.Out == "before\n"),
            ("the last step is the exception", t => t.Steps.Last().GetProperty("event").GetString() == "exception" && t.Steps.Last().GetProperty("note").GetString() == "InvalidOperationException: boom"));

        Check("VB trace: lines, variables, calls and returns",
            TraceRun("VB trace", "vb", """
                Module Program
                    Function Fact(n As Integer) As Integer
                        If n <= 1 Then Return 1
                        Return n * Fact(n - 1)
                    End Function

                    Sub Main()
                        Dim nums As New List(Of Integer) From {1, 2}
                        Dim total = 0
                        For Each x In nums
                            total += x
                        Next
                        Console.WriteLine(total)
                        Console.WriteLine(Fact(3))
                    End Sub
                End Module
                """),
            ("output is unchanged", t => t.Out == "3\n6\n" && t.Note is null),
            ("total reaches 3", t => AnyStep(t, s => Frames(s).Any(f => f.Vars.TryGetValue("total", out var v) && Shown(v) == "3"))),
            ("nums is a List(Of Integer)", t => AnyStep(t, s => Frames(s).Last().Vars.TryGetValue("nums", out var v) && v.GetProperty("k").GetString() == "r"
                && s.GetProperty("heap").GetProperty(v.GetProperty("id").GetInt32().ToString()).GetProperty("t").GetString() == "List(Of Integer)")),
            ("a variable is not shown before its Dim", t => !Frames(t.Steps[0]).Single().Vars.ContainsKey("total")),
            ("recursion shows Main > Fact > Fact", t => AnyStep(t, s => string.Join(">", Frames(s).Select(f => f.Func)) == "Main>Fact>Fact")),
            ("Fact(3) returns 6", t => AnyStep(t, s => s.GetProperty("event").GetString() == "return" && Note(s) == "returns 6")));

        Check("VB trace: a class with Me, a constructor and a property",
            TraceRun("VB class trace", "vb", """
                Class Counter
                    Public Property Name As String
                    Private count As Integer
                    Public Sub New(name As String)
                        MyBase.New()
                        Me.Name = name
                    End Sub
                    Public Sub Inc()
                        count += 1
                    End Sub
                    Public ReadOnly Property Value As Integer
                        Get
                            Return count
                        End Get
                    End Property
                End Class

                Module Program
                    Sub Main()
                        Dim c As New Counter("c")
                        c.Inc()
                        Console.WriteLine(c.Value)
                    End Sub
                End Module
                """),
            ("output is unchanged", t => t.Out == "1\n" && t.Note is null),
            ("Inc's frame shows Me", t => AnyStep(t, s => Frames(s).Last() is var top && top.Func == "Inc" && top.Vars.ContainsKey("Me"))),
            ("Main ends on End Sub, after its output", t => t.Steps.Last() is var end && end.GetProperty("line").GetInt32() == 23
                && end.GetProperty("event").GetString() == "return" && end.GetProperty("out").GetInt32() == 2 && Frames(end).Last().Vars.ContainsKey("c")),
            ("the property getter returns 1", t => AnyStep(t, s => s.GetProperty("event").GetString() == "return" && Note(s) == "returns 1")));

        Check("VB trace: a program the rewrite cannot handle runs untraced, with a note",
            TraceRun("VB untraceable", "vb", "Module Program\n    Sub Main()\n        On Error Resume Next\n        Console.WriteLine(\"ok\")\n    End Sub\nEnd Module\n"),
            ("output is unchanged", t => t.Out == "ok\n"),
            ("there is a note and no trace", t => t.Note is not null && !t.HasTrace));

        Check("C# trace: static fields appear in a Statics frame",
            TraceRun("C# statics trace", "csharp", """
                class Program
                {
                    static int count = 1;
                    static string name = "x";
                    static void Main()
                    {
                        count = 5;
                        System.Console.WriteLine(count + name);
                    }
                }
                """),
            ("output is unchanged", t => t.Out == "5x\n" && t.Note is null),
            ("the last step's first frame is Statics, with the new value", t => Frames(t.Steps.Last()).First() is var st && st.Func == "Statics"
                && st.Vars.TryGetValue("Program.count", out var c) && Shown(c) == "5" && st.Vars.ContainsKey("Program.name")));

        Check("C# trace: recording starts at the first breakpoint reached",
            TraceRun("C# breakpoint trace", "csharp", "int t = 0;\nfor (int i = 0; i < 10; i++)\n{\n    t += i;\n}\nConsole.WriteLine(t);\n", breakpoints: [6]),
            ("output is unchanged", t => t.Out == "45\n"),
            ("the first step is on the breakpoint line", t => t.Steps.Length > 0 && t.Steps[0].GetProperty("line").GetInt32() == 6),
            ("the steps before it are counted", t => t.Trace.GetProperty("skipped").GetInt32() > 10));

        Check("C# trace: a breakpoint never reached records nothing",
            TraceRun("C# breakpoint unreached", "csharp", "Console.WriteLine(1);\n", breakpoints: [40]),
            ("output is unchanged and nothing recorded", t => t.Out == "1\n" && t.Steps.Length == 0));

        Check("C# trace: an object keeps its id at every step",
            TraceRun("C# stable ids", "csharp", "var a = new List<int>();\na.Add(1);\na.Add(2);\nConsole.WriteLine(a.Count);\n"),
            ("every step shows a as the same object", t =>
            {
                var ids = t.Steps.Select(s => Frames(s).Last()).Where(f => f.Vars.ContainsKey("a")).Select(f => Shown(f.Vars["a"])).ToArray();
                return ids.Length > 1 && ids.Distinct().Count() == 1;
            }));

        Case("untraced runs are unaffected after a traced one", "csharp",
            [("/Program.cs", "Console.WriteLine(\"plain\");\n")],
            expectOut: "plain\n", expectExit: 0);
    }
}
