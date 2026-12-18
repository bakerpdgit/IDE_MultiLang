using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.Text;
using CS = Microsoft.CodeAnalysis.CSharp;
using CSSyntax = Microsoft.CodeAnalysis.CSharp.Syntax;
using VB = Microsoft.CodeAnalysis.VisualBasic;
using VBSyntax = Microsoft.CodeAnalysis.VisualBasic.Syntax;

namespace DotNetCoder;

/// <summary>
/// Suggestions for the editor (src/ide/complete/dotnet.ts): what a name can be at the cursor, from
/// Roslyn's own <see cref="SemanticModel.LookupSymbols"/>. Nothing is compiled to IL and nothing of
/// the program runs.
///
/// After a dot, the members of what is before it: a namespace's namespaces and types, a type's
/// static members, a value's instance members (extension methods included). Otherwise everything in
/// scope whose name starts with what has been typed (locals, members, types, namespaces); the page
/// adds the keywords and templates.
///
/// One compilation per language is kept and only its tree is swapped for each request
/// (<see cref="Compilation.ReplaceSyntaxTree"/>), so the references are bound once rather than on
/// every keystroke. Free of JS interop, like Runner.cs, so the desktop tests compile it.
/// </summary>
public static class Completion
{
    private const int MaxItems = 300;
    private static readonly Dictionary<string, (Compilation Compilation, SyntaxTree Tree, int References)> Cache = new();

    /// <summary>
    /// The suggestions at <paramref name="position"/> (a UTF-16 offset into <paramref name="code"/>) as
    /// <c>{"member":bool,"items":[{"n":name,"k":kind,"o":overloads}]}</c>, or <c>null</c> when there is
    /// nothing to say (a dot after something Roslyn cannot place). Signatures are left to
    /// <see cref="Describe"/>: writing one for every item took most of the time.
    /// </summary>
    internal static string Complete(string language, string code, int position)
    {
        try
        {
            var found = Lookup(language, code, position);
            if (found is null) return "null";
            var items = found.Value.Symbols
                .Select(g => new Item(g[0].Name, Kind(g[0]), g.Count))
                .ToList();
            return JsonSerializer.Serialize(new Result(found.Value.Member, items));
        }
        catch (Exception)
        {
            // A suggestion is never worth an error: the editor falls back to its own.
            return "null";
        }
    }

    /// <summary>
    /// One suggestion's declaration as the student would write it (each overload on a line, at most
    /// five), as <c>{"d":text}</c>, or <c>null</c>.
    /// </summary>
    internal static string Describe(string language, string code, int position, string name)
    {
        try
        {
            var found = Lookup(language, code, position);
            var group = found?.Symbols.FirstOrDefault(g => g[0].Name == name);
            if (found is null || group is null) return "null";
            var lines = group.Take(5).Select(s => Detail(s, found.Value.Model, found.Value.Position)).ToList();
            if (group.Count > 5) lines.Add($"(+{group.Count - 5} more)");
            return JsonSerializer.Serialize(new Described(string.Join("\n", lines)));
        }
        catch (Exception)
        {
            return "null";
        }
    }

    private sealed record Item(string n, string k, int o);
    private sealed record Result(bool member, List<Item> items);
    private sealed record Described(string d);

    /// <summary>What can be suggested at the cursor, grouped by name (overloads together) and ranked.</summary>
    private static (bool Member, List<List<ISymbol>> Symbols, SemanticModel Model, int Position)? Lookup(string language, string code, int position)
    {
        if (Runner.ReferenceCount() == 0) return null;
        language = language == "vb" ? "vb" : "csharp";
        position = Math.Clamp(position, 0, code.Length);
        var vb = language == "vb";
        var (model, tree) = Model(language, code);

        var wordStart = position;
        while (wordStart > 0 && IsNameChar(code[wordStart - 1])) wordStart--;
        var prefix = code[wordStart..position];
        var dot = wordStart - 1;
        while (dot >= 0 && (code[dot] == ' ' || code[dot] == '\t')) dot--;

        IEnumerable<ISymbol>? symbols;
        var member = false;
        if (dot >= 0 && code[dot] == '.')
        {
            var target = vb ? VbTarget(tree, dot) : CsTarget(tree, dot);
            if (target is null) return null;
            member = true;
            symbols = MembersOf(model, target, wordStart);
            if (symbols is null) return null;
        }
        else if (prefix.Length > 0 && char.IsDigit(prefix[0]))
        {
            return null;
        }
        else
        {
            symbols = model.LookupSymbols(wordStart);
        }

        var groups = symbols
            .Where(s => s.CanBeReferencedByName && !s.Name.StartsWith("__", StringComparison.Ordinal))
            // Outside a member access, only what starts with what is typed (case aside): every type in
            // System is in scope, far too many to send. Typing on filters further on the page.
            .Where(s => member || prefix.Length == 0 || s.Name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            .Where(s => member || prefix.Length > 0 || s.Kind is SymbolKind.Local or SymbolKind.Parameter or SymbolKind.Field or SymbolKind.Property or SymbolKind.Method or SymbolKind.RangeVariable)
            .GroupBy(s => s.Name, vb ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal)
            .Select(g => g.ToList())
            .OrderBy(g => Rank(g[0]))
            .ThenBy(g => g[0].Name, StringComparer.OrdinalIgnoreCase)
            .Take(MaxItems)
            .ToList();
        return (member, groups, model, wordStart);
    }

    private static bool IsNameChar(char c) => char.IsLetterOrDigit(c) || c == '_';

    /// <summary>The last request's text and model: Describe asks about the same text Complete just did.</summary>
    private static (string Language, string Code, SemanticModel Model, SyntaxTree Tree)? _last;

    /// <summary>The program's tree in the language's kept compilation, and its semantic model.</summary>
    private static (SemanticModel Model, SyntaxTree Tree) Model(string language, string code)
    {
        if (_last is { } last && last.Language == language && last.Code == code) return (last.Model, last.Tree);
        var vb = language == "vb";
        var path = vb ? "/Program.vb" : "/Program.cs";
        SyntaxTree tree = vb
            ? VB.VisualBasicSyntaxTree.ParseText(SourceText.From(code, Encoding.UTF8), new VB.VisualBasicParseOptions(VB.LanguageVersion.Latest), path)
            : CS.CSharpSyntaxTree.ParseText(SourceText.From(code, Encoding.UTF8), new CS.CSharpParseOptions(CS.LanguageVersion.Latest), path);
        Compilation compilation;
        if (Cache.TryGetValue(language, out var kept) && kept.References == Runner.ReferenceCount())
        {
            compilation = kept.Compilation.ReplaceSyntaxTree(kept.Tree, tree);
        }
        else
        {
            var sources = new List<(string Path, string Text)> { (path, code) };
            compilation = vb ? Runner.CreateVisualBasicCompilation("Completion", sources) : Runner.CreateCSharpCompilation("Completion", sources);
            tree = compilation.SyntaxTrees.First(t => t.FilePath == path);
        }
        Cache[language] = (compilation, tree, Runner.ReferenceCount());
        var model = compilation.GetSemanticModel(tree);
        _last = (language, code, model, tree);
        return (model, tree);
    }

    /// <summary>C#: what stands before the dot at <paramref name="dot"/>.</summary>
    private static SyntaxNode? CsTarget(SyntaxTree tree, int dot)
    {
        var token = tree.GetRoot().FindToken(dot);
        if (!token.IsKind(CS.SyntaxKind.DotToken) && !token.IsKind(CS.SyntaxKind.QuestionToken)) return null;
        return token.Parent switch
        {
            CSSyntax.MemberAccessExpressionSyntax m => m.Expression,
            CSSyntax.QualifiedNameSyntax q => q.Left,
            CSSyntax.MemberBindingExpressionSyntax b => b.FirstAncestorOrSelf<CSSyntax.ConditionalAccessExpressionSyntax>()?.Expression,
            _ => null,
        };
    }

    /// <summary>Visual Basic: what stands before the dot at <paramref name="dot"/>.</summary>
    private static SyntaxNode? VbTarget(SyntaxTree tree, int dot)
    {
        var token = tree.GetRoot().FindToken(dot);
        if (!token.IsKind(VB.SyntaxKind.DotToken)) return null;
        return token.Parent switch
        {
            VBSyntax.MemberAccessExpressionSyntax m => m.Expression,
            VBSyntax.QualifiedNameSyntax q => q.Left,
            _ => null,
        };
    }

    /// <summary>The members reachable after a dot following <paramref name="target"/>, or null if it cannot be placed.</summary>
    private static IEnumerable<ISymbol>? MembersOf(SemanticModel model, SyntaxNode target, int position)
    {
        var info = model.GetSymbolInfo(target);
        var symbol = info.Symbol ?? info.CandidateSymbols.FirstOrDefault();
        if (symbol is INamespaceSymbol or ITypeSymbol { TypeKind: not TypeKind.Error }) return MembersOfName(model, symbol, position);
        var type = model.GetTypeInfo(target).Type;
        if (type is null || type.TypeKind == TypeKind.Error)
        {
            // Found, but where a type was wanted (see below): a value's own type.
            type = symbol switch
            {
                ILocalSymbol l => l.Type,
                IParameterSymbol p => p.Type,
                IFieldSymbol f => f.Type,
                IPropertySymbol p => p.Type,
                _ => type,
            };
        }
        if (symbol is null && (type is null || type.TypeKind == TypeKind.Error))
        {
            // `nums.Ad` with the next line after it parses as a declaration whose type is `nums.Ad`,
            // so `nums` was bound as a type name and found nothing. Bind it as the value it is.
            var expr = model.Language == LanguageNames.VisualBasic
                ? (SyntaxNode)VB.SyntaxFactory.ParseExpression(target.ToString())
                : CS.SyntaxFactory.ParseExpression(target.ToString());
            var again = model.GetSpeculativeSymbolInfo(target.SpanStart, expr, SpeculativeBindingOption.BindAsExpression);
            var found = again.Symbol ?? again.CandidateSymbols.FirstOrDefault();
            if (found is INamespaceSymbol or ITypeSymbol) return MembersOfName(model, found, position);
            type = model.GetSpeculativeTypeInfo(target.SpanStart, expr, SpeculativeBindingOption.BindAsExpression).Type;
        }
        if (type is null || type.TypeKind == TypeKind.Error) return null;
        return model.LookupSymbols(position, type, includeReducedExtensionMethods: true)
            .Where(s => !s.IsStatic || s is IMethodSymbol { MethodKind: MethodKind.ReducedExtension })
            .Where(s => s is not IMethodSymbol { MethodKind: MethodKind.Constructor or MethodKind.StaticConstructor });
    }

    /// <summary>
    /// After a namespace, its namespaces and types; after a type name, its static members and nested
    /// types. (A value whose type has the same name as the type, `Color Color`, is reported as the
    /// value, so it never comes here.)
    /// </summary>
    private static IEnumerable<ISymbol> MembersOfName(SemanticModel model, ISymbol symbol, int position) => symbol switch
    {
        INamespaceSymbol ns => model.LookupNamespacesAndTypes(position, ns),
        ITypeSymbol t => model.LookupStaticMembers(position, t).Concat(model.LookupNamespacesAndTypes(position, t)),
        _ => [],
    };

    /// <summary>The program's own names first, then members, types and namespaces.</summary>
    private static int Rank(ISymbol s) => s.Kind switch
    {
        SymbolKind.Local or SymbolKind.Parameter or SymbolKind.RangeVariable => 0,
        SymbolKind.Field or SymbolKind.Property or SymbolKind.Method or SymbolKind.Event => s.Locations.Any(l => l.IsInSource) ? 1 : 2,
        SymbolKind.NamedType => s.Locations.Any(l => l.IsInSource) ? 1 : 3,
        _ => 4,
    };

    /// <summary>CodeMirror's icon names (Completion.type).</summary>
    private static string Kind(ISymbol s) => s switch
    {
        IMethodSymbol { MethodKind: MethodKind.ReducedExtension or MethodKind.Ordinary } m when !m.IsStatic || m.MethodKind == MethodKind.ReducedExtension => "method",
        IMethodSymbol => "function",
        IPropertySymbol or IEventSymbol => "property",
        IFieldSymbol { IsConst: true } => "constant",
        IFieldSymbol f when f.ContainingType?.TypeKind == TypeKind.Enum => "enum",
        IFieldSymbol or ILocalSymbol or IParameterSymbol or IRangeVariableSymbol => "variable",
        INamedTypeSymbol { TypeKind: TypeKind.Interface } => "interface",
        INamedTypeSymbol { TypeKind: TypeKind.Enum } => "enum",
        INamedTypeSymbol => "class",
        INamespaceSymbol => "namespace",
        _ => "text",
    };

    private static readonly SymbolDisplayFormat DetailFormat = SymbolDisplayFormat.MinimallyQualifiedFormat
        .WithMemberOptions(SymbolDisplayMemberOptions.IncludeParameters | SymbolDisplayMemberOptions.IncludeType | SymbolDisplayMemberOptions.IncludeContainingType)
        .WithParameterOptions(SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeName | SymbolDisplayParameterOptions.IncludeParamsRefOut | SymbolDisplayParameterOptions.IncludeDefaultValue);

    /// <summary>The declaration, as the student would write it.</summary>
    private static string Detail(ISymbol s, SemanticModel model, int position)
    {
        string text;
        try
        {
            text = s switch
            {
                ILocalSymbol l => $"{l.Type.ToMinimalDisplayString(model, position)} {l.Name}",
                IParameterSymbol p => $"{p.Type.ToMinimalDisplayString(model, position)} {p.Name}",
                INamespaceSymbol n => $"namespace {n.ToDisplayString()}",
                INamedTypeSymbol t => $"{t.TypeKind.ToString().ToLowerInvariant()} {t.ToDisplayString()}",
                _ => s.ToMinimalDisplayString(model, position, DetailFormat),
            };
        }
        catch (Exception)
        {
            text = s.Name;
        }
        return text.Length > 200 ? text[..200] + "…" : text;
    }
}
