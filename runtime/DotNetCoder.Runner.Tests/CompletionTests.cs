using System.Diagnostics;
using System.Text.Json;

namespace DotNetCoder.Tests;

/// <summary>
/// Editor suggestions (Completion.cs): what Roslyn says a name can be at the cursor. `|` in each
/// program marks the cursor.
/// </summary>
internal static partial class Harness
{
    private static (bool Member, string[] Names, Dictionary<string, (string Kind, string Detail)> Items)? Suggest(string language, string code)
    {
        var at = code.IndexOf('|');
        var json = Completion.Complete(language, code.Remove(at, 1), at);
        if (json == "null") return null;
        using var doc = JsonDocument.Parse(json);
        var items = doc.RootElement.GetProperty("items").EnumerateArray()
            .Select(i => (Name: i.GetProperty("n").GetString()!, Kind: i.GetProperty("k").GetString()!, Detail: i.GetProperty("o").GetInt32().ToString()))
            .ToList();
        return (doc.RootElement.GetProperty("member").GetBoolean(), items.Select(i => i.Name).ToArray(), items.ToDictionary(i => i.Name, i => (i.Kind, i.Detail)));
    }

    private static void Suggests(string name, string language, string code, string[] want, string[]? not = null, bool member = true)
    {
        var r = Suggest(language, code);
        if (r is null) { Fail(name, "no suggestions at all"); return; }
        var missing = want.Where(w => !r.Value.Names.Contains(w)).ToArray();
        var unwanted = (not ?? []).Where(n => r.Value.Names.Contains(n)).ToArray();
        if (missing.Length > 0 || unwanted.Length > 0 || r.Value.Member != member)
            Fail(name, $"missing [{string.Join(", ", missing)}], unwanted [{string.Join(", ", unwanted)}], member {r.Value.Member}; got {Trunc(string.Join(", ", r.Value.Names))}");
        else
            Pass(name, $"{r.Value.Names.Length} suggestions");
    }

    private static void CompletionCases()
    {
        Report.WriteLine();
        Report.WriteLine("Completion");

        Suggests("C#: a type's static members", "csharp",
            "class P { static void Main() { Console.| } }",
            want: ["WriteLine", "ReadLine", "Write"], not: ["GetHashCode", "ToString"]);

        Suggests("C#: a string's instance members, extension methods included", "csharp",
            "class P { static void Main() { var s = \"hi\"; s.| } }",
            want: ["Length", "ToUpper", "Substring", "Contains", "Select"], not: ["Format", "Empty"]);

        Suggests("C#: a List<int> local, mid-word, and the next line still parses", "csharp",
            "using System.Collections.Generic;\nclass P { static void Main() {\n    var nums = new List<int>();\n    nums.Ad|\n    Console.WriteLine(nums.Count);\n} }",
            want: ["Add", "AddRange", "Count"]);

        Suggests("C#: top-level statements and Math", "csharp",
            "int x = 3;\nvar y = Math.|",
            want: ["Sqrt", "Max", "PI"]);

        Suggests("C#: a namespace's namespaces and types", "csharp",
            "using System.|",
            want: ["Collections", "Linq", "Text", "Console"]);

        Suggests("C#: the program's own class and its members", "csharp",
            "class Dog { public string Name = \"\"; public void Bark() {} }\nclass P { static void Main() { var d = new Dog(); d.| } }",
            want: ["Name", "Bark"]);

        Suggests("C#: ?. after a nullable value", "csharp",
            "class P { static void Main() { string? s = null; var n = s?.| } }",
            want: ["Length", "Trim"]);

        Suggests("C#: names in scope by prefix, locals first", "csharp",
            "class P { static void Main() { int counter = 0; int count = 1; cou| } }",
            want: ["counter", "count"], member: false);
        var scope = Suggest("csharp", "class P { static void Main() { int counter = 0; Con| } }");
        if (scope is { } sc && sc.Names.Contains("Console") && sc.Names.All(n => n.StartsWith("Con", StringComparison.OrdinalIgnoreCase)))
            Pass("C#: only names starting with what is typed", $"{sc.Names.Length} names");
        else Fail("C#: only names starting with what is typed", Trunc(string.Join(", ", scope?.Names ?? [])) ?? "null");

        var detail = Suggest("csharp", "class P { static void Main() { Console.| } }");
        if (detail?.Items.TryGetValue("WriteLine", out var wl) == true && wl.Kind == "function" && int.Parse(wl.Detail) > 10)
            Pass("C#: a static method, with its overload count", $"{wl.Detail} overloads");
        else Fail("C#: a static method, with its overload count", detail is null ? "null" : string.Join("; ", detail.Value.Items.Take(3)));

        var described = Completion.Describe("csharp", "class P { static void Main() { var s = \"a\"; s. } }", 46, "Substring");
        if (described.Contains("string.Substring(int startIndex)") && described.Contains("\\n"))
            Pass("C#: Describe gives each overload's declaration", Trunc(described)!);
        else Fail("C#: Describe gives each overload's declaration", described);
        var vbDescribed = Completion.Describe("vb", "Module M\n    Sub Main()\n        Console.\n    End Sub\nEnd Module", 40, "ReadLine");
        if (vbDescribed.Contains("ReadLine")) Pass("VB: Describe", Trunc(vbDescribed)!);
        else Fail("VB: Describe", vbDescribed);

        if (Suggest("csharp", "class P { static void Main() { nothingHere.| } }") is null)
            Pass("C#: nothing after a name that does not exist", "null");
        else Fail("C#: nothing after a name that does not exist", "got suggestions");

        Suggests("VB: Console's members", "vb",
            "Module Program\n    Sub Main()\n        Console.|\n    End Sub\nEnd Module",
            want: ["WriteLine", "ReadLine"]);

        Suggests("VB: a String variable's members", "vb",
            "Module Program\n    Sub Main()\n        Dim x As String = \"a\"\n        x.|\n    End Sub\nEnd Module",
            want: ["Length", "ToUpper", "Substring"]);

        Suggests("VB: names by prefix, case aside", "vb",
            "Module Program\n    Sub Main()\n        Dim total As Integer = 0\n        TOT|\n    End Sub\nEnd Module",
            want: ["total"], member: false);

        // How long a warm request takes on desktop .NET (the browser's interpreter is slower).
        var code = "using System.Collections.Generic;\nclass P { static void Main() {\n    var nums = new List<int>();\n    nums.|\n} }";
        Suggest("csharp", code);
        var sw = Stopwatch.StartNew();
        for (var i = 0; i < 10; i++) Suggest("csharp", code.Replace("nums.|", $"nums.Add({i});\n    nums.|"));
        Pass("C#: warm request time", $"{sw.ElapsedMilliseconds / 10.0:0.0} ms each on desktop");
    }
}
