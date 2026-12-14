using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.VisualBasic;
using CS = Microsoft.CodeAnalysis.CSharp.Syntax;
using CSF = Microsoft.CodeAnalysis.CSharp.SyntaxFactory;
using VB = Microsoft.CodeAnalysis.VisualBasic.Syntax;
using VBF = Microsoft.CodeAnalysis.VisualBasic.SyntaxFactory;

namespace DotNetCoder;

/// <summary>
/// Adds a variable trace to a compiled program, by rewriting its syntax trees with what the
/// semantic model knows:
///
/// - before every statement, <c>__MultiCoderTrace.Line(line, names, values)</c> with each local and
///   parameter of the function that is in scope and definitely assigned there (and <c>this</c> /
///   <c>Me</c> in a class's instance members);
/// - around every function body, <c>Enter(name)</c> and a <c>try … finally Leave()</c>, so the
///   recorder keeps a call stack (expression-bodied members are turned into blocks for this);
/// - every <c>return e</c> becomes <c>return Ret(line, e)</c>, which records the value returned;
/// - a function with no value to return gets <c>Done(line, names, values)</c>, a return step with
///   its variables as they are then, before each bare <c>return</c> / <c>Exit Sub</c> and at the end
///   of its body (on the closing line), and top-level statements get one after the last of them, so
///   the last line's output and changes are seen. One that cannot be reached is only a warning.
///
/// <c>__MultiCoderTrace</c> is a small class added to the program as source (<see cref="CSharpHelper"/>,
/// <see cref="VisualBasicHelper"/>). It reaches <see cref="TraceRecorder"/> through delegates kept in
/// AppContext data, so the program needs no reference to this assembly.
///
/// Async methods and iterators are left alone: their bodies are resumed from elsewhere, so a call
/// stack built from Enter / Leave would be wrong. So are VB lambdas. The rewritten trees are compiled
/// as they stand; the student's own compile has already reported every diagnostic, and a rewrite the
/// compiler refuses makes the program run without a trace (see Runner.Compile).
/// </summary>
internal static class TraceRewriter
{
    internal const string HelperPath = "<trace>";

    internal const string CSharpHelper = $$"""
        #nullable disable
        internal static class __MultiCoderTrace
        {
            private static readonly global::System.Action<int, string[], object[]> LineHook = (global::System.Action<int, string[], object[]>)global::System.AppContext.GetData("{{TraceRecorder.LineKey}}");
            private static readonly global::System.Action<string> EnterHook = (global::System.Action<string>)global::System.AppContext.GetData("{{TraceRecorder.EnterKey}}");
            private static readonly global::System.Action LeaveHook = (global::System.Action)global::System.AppContext.GetData("{{TraceRecorder.LeaveKey}}");
            private static readonly global::System.Action<int, object> ReturnHook = (global::System.Action<int, object>)global::System.AppContext.GetData("{{TraceRecorder.ReturnKey}}");
            private static readonly global::System.Action<int, string[], object[]> EndHook = (global::System.Action<int, string[], object[]>)global::System.AppContext.GetData("{{TraceRecorder.EndKey}}");
            public static void Line(int n) => LineHook(n, null, null);
            public static void Line(int n, string[] names, object[] values) => LineHook(n, names, values);
            public static void Enter(string f) => EnterHook(f);
            public static void Leave() => LeaveHook();
            public static T Ret<T>(int n, T v) { ReturnHook(n, v); return v; }
            public static void Done(int n) => EndHook(n, null, null);
            public static void Done(int n, string[] names, object[] values) => EndHook(n, names, values);
        }
        """;

    internal const string VisualBasicHelper = $$"""
        Friend NotInheritable Class __MultiCoderTrace
            Private Shared ReadOnly LineHook As Global.System.Action(Of Integer, String(), Object()) = DirectCast(Global.System.AppContext.GetData("{{TraceRecorder.LineKey}}"), Global.System.Action(Of Integer, String(), Object()))
            Private Shared ReadOnly EnterHook As Global.System.Action(Of String) = DirectCast(Global.System.AppContext.GetData("{{TraceRecorder.EnterKey}}"), Global.System.Action(Of String))
            Private Shared ReadOnly LeaveHook As Global.System.Action = DirectCast(Global.System.AppContext.GetData("{{TraceRecorder.LeaveKey}}"), Global.System.Action)
            Private Shared ReadOnly ReturnHook As Global.System.Action(Of Integer, Object) = DirectCast(Global.System.AppContext.GetData("{{TraceRecorder.ReturnKey}}"), Global.System.Action(Of Integer, Object))
            Private Shared ReadOnly EndHook As Global.System.Action(Of Integer, String(), Object()) = DirectCast(Global.System.AppContext.GetData("{{TraceRecorder.EndKey}}"), Global.System.Action(Of Integer, String(), Object()))
            Public Shared Sub Line(n As Integer)
                LineHook.Invoke(n, Nothing, Nothing)
            End Sub
            Public Shared Sub Line(n As Integer, names As String(), values As Object())
                LineHook.Invoke(n, names, values)
            End Sub
            Public Shared Sub Enter(f As String)
                EnterHook.Invoke(f)
            End Sub
            Public Shared Sub Leave()
                LeaveHook.Invoke()
            End Sub
            Public Shared Function Ret(Of T)(n As Integer, v As T) As T
                ReturnHook.Invoke(n, v)
                Return v
            End Function
            Public Shared Sub Done(n As Integer)
                EndHook.Invoke(n, Nothing, Nothing)
            End Sub
            Public Shared Sub Done(n As Integer, names As String(), values As Object())
                EndHook.Invoke(n, names, values)
            End Sub
        End Class
        """;

    /// <summary>The same program with a trace added, plus the helper class.</summary>
    internal static Compilation Instrument(Compilation compilation)
    {
        var replacements = new List<(SyntaxTree Old, SyntaxTree New)>();
        ParseOptions? options = null;
        foreach (var tree in compilation.SyntaxTrees)
        {
            options ??= tree.Options;
            if (tree.FilePath == Runner.ImplicitUsingsPath) continue;
            var model = compilation.GetSemanticModel(tree);
            var root = tree.GetRoot();
            var rewritten = compilation is CSharpCompilation
                ? new CSharpTracer(model).Visit(root)
                : new VisualBasicTracer(model).Visit(root);
            replacements.Add((tree, tree.WithRootAndOptions(rewritten!, tree.Options)));
        }
        foreach (var (old, @new) in replacements) compilation = compilation.ReplaceSyntaxTree(old, @new);
        var helper = compilation is CSharpCompilation
            ? CSharpSyntaxTree.ParseText(CSharpHelper, (CSharpParseOptions?)options, HelperPath)
            : VisualBasicSyntaxTree.ParseText(VisualBasicHelper, (VisualBasicParseOptions?)options, HelperPath);
        return compilation.AddSyntaxTrees(helper);
    }

    private static int LineOf(SyntaxNode node) => node.GetLocation().GetLineSpan().StartLinePosition.Line + 1;

    /// <summary>A value of this type can be put in an object[] (so not a Span, not a pointer).</summary>
    private static bool Boxable(ITypeSymbol? type) =>
        type is not null and not IErrorTypeSymbol && !type.IsRefLikeType && type.TypeKind is not (TypeKind.Pointer or TypeKind.FunctionPointer);

    /// <summary>The type can be written as a type argument (no anonymous types in it).</summary>
    private static bool Nameable(ITypeSymbol type) => type switch
    {
        IErrorTypeSymbol => false,
        IArrayTypeSymbol a => Nameable(a.ElementType),
        INamedTypeSymbol n => !n.IsAnonymousType && n.TypeArguments.All(Nameable),
        _ => true,
    };

    private static string FrameName(IMethodSymbol fn, bool vb) => fn.MethodKind switch
    {
        MethodKind.Constructor => vb ? "New" : "new " + fn.ContainingType.Name,
        MethodKind.StaticConstructor => vb ? "Shared New" : "static " + fn.ContainingType.Name,
        MethodKind.PropertyGet => (vb ? "Get " : "get ") + fn.AssociatedSymbol?.Name,
        MethodKind.PropertySet => (vb ? "Set " : "set ") + fn.AssociatedSymbol?.Name,
        MethodKind.AnonymousFunction or MethodKind.LambdaMethod => vb ? "Function" : "lambda",
        _ => fn.Name,
    };

    /// <summary>
    /// Whether "this" / "Me" means an object worth showing here: an instance member of a class
    /// (a struct's is a copy, and a lambda's would capture it).
    /// </summary>
    private static bool ShowsThis(IMethodSymbol fn) =>
        !fn.IsStatic
        && fn.ContainingType?.TypeKind == TypeKind.Class
        && fn.MethodKind is MethodKind.Ordinary or MethodKind.Constructor or MethodKind.PropertyGet or MethodKind.PropertySet
            or MethodKind.EventAdd or MethodKind.EventRemove or MethodKind.ExplicitInterfaceImplementation;

    // ── C# ──────────────────────────────────────────────────────────────

    private sealed class CSharpTracer : CSharpSyntaxRewriter
    {
        private const string T = "global::__MultiCoderTrace";
        private readonly SemanticModel _m;
        private readonly Dictionary<IMethodSymbol, bool> _traceable = new(SymbolEqualityComparer.Default);

        public CSharpTracer(SemanticModel model) => _m = model;

        private static bool IsTopLevel(IMethodSymbol fn) => fn.Name == WellKnownMemberNames.TopLevelStatementsEntryPointMethodName;

        private bool Traceable(IMethodSymbol fn)
        {
            if (_traceable.TryGetValue(fn, out var ok)) return ok;
            ok = IsTopLevel(fn)
                || (!fn.IsAsync && fn.MethodKind != MethodKind.Destructor
                    && !fn.DeclaringSyntaxReferences.Any(r => ContainsYield(r.GetSyntax())));
            _traceable[fn] = ok;
            return ok;
        }

        private static bool ContainsYield(SyntaxNode function) =>
            function.DescendantNodes(n => n == function || n is not (CS.AnonymousFunctionExpressionSyntax or CS.LocalFunctionStatementSyntax))
                .OfType<CS.YieldStatementSyntax>()
                .Any();

        /// <summary>The function a position is in, if its statements are traced.</summary>
        private IMethodSymbol? TracedFunction(int position) =>
            _m.GetEnclosingSymbol(position) is IMethodSymbol fn && Traceable(fn) ? fn : null;

        // Statements in blocks and switch sections.
        public override SyntaxList<TNode> VisitList<TNode>(SyntaxList<TNode> list)
        {
            if (typeof(TNode) != typeof(CS.StatementSyntax)) return base.VisitList(list);
            var result = new List<TNode>(list.Count * 2);
            foreach (var item in list)
            {
                var visited = VisitListElement(item);
                if (visited is null) continue;
                if (TraceBefore((CS.StatementSyntax)(SyntaxNode)item) is { } trace) result.Add((TNode)(SyntaxNode)trace);
                result.Add(visited);
            }
            return CSF.List(result);
        }

        // `if (x) y++;`: the embedded statement becomes { trace; y++; }.
        public override SyntaxNode? Visit(SyntaxNode? node)
        {
            var result = base.Visit(node);
            if (node is CS.StatementSyntax s && result is CS.StatementSyntax r && IsEmbedded(s) && TraceBefore(s) is { } trace)
                return CSF.Block(trace, r);
            return result;
        }

        private static bool IsEmbedded(CS.StatementSyntax s) =>
            s.Parent is CS.IfStatementSyntax or CS.ElseClauseSyntax or CS.WhileStatementSyntax or CS.DoStatementSyntax
                or CS.ForStatementSyntax or CS.CommonForEachStatementSyntax or CS.UsingStatementSyntax
                or CS.LockStatementSyntax or CS.FixedStatementSyntax;

        // Top-level statements.
        public override SyntaxNode? VisitCompilationUnit(CS.CompilationUnitSyntax node)
        {
            var unit = (CS.CompilationUnitSyntax)base.VisitCompilationUnit(node)!;
            var members = new List<CS.MemberDeclarationSyntax>();
            var lastGlobal = -1;
            for (var i = 0; i < node.Members.Count; i++) if (node.Members[i] is CS.GlobalStatementSyntax) lastGlobal = i;
            for (var i = 0; i < node.Members.Count; i++)
            {
                if (node.Members[i] is CS.GlobalStatementSyntax g && TraceBefore(g.Statement) is { } trace) members.Add(CSF.GlobalStatement(trace));
                members.Add(unit.Members[i]);
                if (i == lastGlobal && ProgramEnd(node) is { } end) members.Add(CSF.GlobalStatement(end));
            }
            return unit.WithMembers(CSF.List(members));
        }

        /// <summary>After the last top-level statement: the program's end (line 0, its last step's).</summary>
        private CS.StatementSyntax? ProgramEnd(CS.CompilationUnitSyntax node)
        {
            var statements = node.Members.OfType<CS.GlobalStatementSyntax>().Select(g => g.Statement).ToList();
            var last = statements.LastOrDefault(s => s is not CS.LocalFunctionStatementSyntax);
            if (last is null || TracedFunction(last.SpanStart) is not { } fn) return null;
            return LineCall(0, Variables(last.Span.End, fn, last, atExit: true), "Done");
        }

        /// <summary>The end of a block body of a function with no value to return.</summary>
        private CS.StatementSyntax BodyEnd(CS.BlockSyntax body, IMethodSymbol fn)
        {
            var last = body.Statements.LastOrDefault(s => s is not CS.LocalFunctionStatementSyntax);
            var line = body.CloseBraceToken.GetLocation().GetLineSpan().StartLinePosition.Line + 1;
            // Looked up just after the last statement: the closing brace is outside the block's locals.
            return LineCall(line, Variables(last?.Span.End ?? body.OpenBraceToken.Span.End, fn, last, atExit: true), "Done");
        }

        private CS.StatementSyntax? TraceBefore(CS.StatementSyntax s)
        {
            if (s is CS.BlockSyntax or CS.LocalFunctionStatementSyntax or CS.EmptyStatementSyntax or CS.LabeledStatementSyntax) return null;
            if (TracedFunction(s.SpanStart) is not { } fn) return null;
            return LineCall(LineOf(s), Variables(s.SpanStart, fn, s));
        }

        private static CS.StatementSyntax LineCall(int line, List<(string Name, string Expr)> vars, string call = "Line")
        {
            var text = vars.Count == 0
                ? $"{T}.{call}({line});"
                : $"{T}.{call}({line}, new string[] {{ {string.Join(", ", vars.Select(v => "\"" + v.Name + "\""))} }}, new object[] {{ {string.Join(", ", vars.Select(v => v.Expr))} }});";
            return CSF.ParseStatement(text);
        }

        /// <summary>
        /// The function's own parameters and locals that may be read at this point (definitely
        /// assigned on entry to <paramref name="statement"/>, or on leaving it with
        /// <paramref name="atExit"/>), parameters first.
        /// </summary>
        private List<(string Name, string Expr)> Variables(int position, IMethodSymbol fn, CS.StatementSyntax? statement, bool atExit = false)
        {
            var assigned = new HashSet<ISymbol>(SymbolEqualityComparer.Default);
            var flowKnown = false;
            if (statement is not null)
            {
                try
                {
                    var flow = _m.AnalyzeDataFlow(statement);
                    if (flow is { Succeeded: true })
                    {
                        assigned.UnionWith(flow.DefinitelyAssignedOnEntry);
                        if (atExit) assigned.UnionWith(flow.DefinitelyAssignedOnExit);
                        flowKnown = true;
                    }
                }
                catch (ArgumentException)
                {
                    // Not a statement the analysis accepts; show parameters only.
                }
            }
            var found = new List<(int Order, string Name, string Expr)>();
            foreach (var symbol in _m.LookupSymbols(position))
            {
                if (symbol.Name is "" or "_" || !SymbolEqualityComparer.Default.Equals(symbol.ContainingSymbol, fn)) continue;
                switch (symbol)
                {
                    case IParameterSymbol p:
                        if (IsTopLevel(fn) || !Boxable(p.Type)) continue;
                        if (flowKnown ? !assigned.Contains(p) : p.RefKind == RefKind.Out) continue;
                        found.Add((p.Ordinal - 10_000, p.Name, "@" + p.Name));
                        break;
                    case ILocalSymbol l:
                        if (!flowKnown || !assigned.Contains(l) || !Boxable(l.Type)) continue;
                        var at = l.Locations.FirstOrDefault(x => x.IsInSource)?.SourceSpan.Start ?? int.MaxValue;
                        if (at >= position) continue;
                        found.Add((at, l.Name, "@" + l.Name));
                        break;
                }
            }
            var vars = found.OrderBy(f => f.Order).Select(f => (f.Name, f.Expr)).ToList();
            if (ShowsThis(fn)) vars.Insert(0, ("this", "this"));
            return vars;
        }

        public override SyntaxNode? VisitReturnStatement(CS.ReturnStatementSyntax node)
        {
            var visited = (CS.ReturnStatementSyntax)base.VisitReturnStatement(node)!;
            if (node.Expression is null)
            {
                // `return;`: a return step first, as one falling off the end gets.
                if (TracedFunction(node.SpanStart) is not { } f || !f.ReturnsVoid) return visited;
                return CSF.Block(LineCall(LineOf(node), Variables(node.SpanStart, f, node), "Done"), visited);
            }
            if (visited.Expression is null) return visited;
            if (TracedFunction(node.SpanStart) is not { } fn || IsTopLevel(fn)) return visited;
            if (fn.ReturnsVoid || fn.ReturnsByRef || fn.ReturnsByRefReadonly || !Boxable(fn.ReturnType)) return visited;
            return visited.WithExpression(RetCall(LineOf(node), visited.Expression, fn.ReturnType));
        }

        private static CS.ExpressionSyntax RetCall(int line, CS.ExpressionSyntax value, ITypeSymbol type)
        {
            var typeArgument = Nameable(type) ? "<" + type.ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat) + ">" : "";
            return CSF.InvocationExpression(
                CSF.ParseExpression($"{T}.Ret{typeArgument}"),
                CSF.ArgumentList(CSF.SeparatedList(new[]
                {
                    CSF.Argument(CSF.LiteralExpression(Microsoft.CodeAnalysis.CSharp.SyntaxKind.NumericLiteralExpression, CSF.Literal(line))),
                    CSF.Argument(value),
                })));
        }

        // ── Function bodies ──

        public override SyntaxNode? VisitMethodDeclaration(CS.MethodDeclarationSyntax node) => Function(node, base.VisitMethodDeclaration(node));
        public override SyntaxNode? VisitConstructorDeclaration(CS.ConstructorDeclarationSyntax node) => Function(node, base.VisitConstructorDeclaration(node));
        public override SyntaxNode? VisitOperatorDeclaration(CS.OperatorDeclarationSyntax node) => Function(node, base.VisitOperatorDeclaration(node));
        public override SyntaxNode? VisitConversionOperatorDeclaration(CS.ConversionOperatorDeclarationSyntax node) => Function(node, base.VisitConversionOperatorDeclaration(node));
        public override SyntaxNode? VisitAccessorDeclaration(CS.AccessorDeclarationSyntax node) => Function(node, base.VisitAccessorDeclaration(node));
        public override SyntaxNode? VisitLocalFunctionStatement(CS.LocalFunctionStatementSyntax node) => Function(node, base.VisitLocalFunctionStatement(node));
        public override SyntaxNode? VisitParenthesizedLambdaExpression(CS.ParenthesizedLambdaExpressionSyntax node) => Function(node, base.VisitParenthesizedLambdaExpression(node));
        public override SyntaxNode? VisitSimpleLambdaExpression(CS.SimpleLambdaExpressionSyntax node) => Function(node, base.VisitSimpleLambdaExpression(node));
        public override SyntaxNode? VisitAnonymousMethodExpression(CS.AnonymousMethodExpressionSyntax node) => Function(node, base.VisitAnonymousMethodExpression(node));

        private SyntaxNode? Function(SyntaxNode original, SyntaxNode? visited)
        {
            if (visited is null) return null;
            var fn = original is CS.AnonymousFunctionExpressionSyntax
                ? _m.GetSymbolInfo(original).Symbol as IMethodSymbol
                : _m.GetDeclaredSymbol(original) as IMethodSymbol;
            if (fn is null || IsTopLevel(fn) || !Traceable(fn)) return visited;
            var name = FrameName(fn, vb: false);
            var originalBody = original switch
            {
                CS.BaseMethodDeclarationSyntax m => m.ExpressionBody,
                CS.AccessorDeclarationSyntax a => a.ExpressionBody,
                CS.LocalFunctionStatementSyntax f => f.ExpressionBody,
                _ => null,
            };
            var originalBlock = original switch
            {
                CS.AnonymousFunctionExpressionSyntax l => l.Block,
                CS.BaseMethodDeclarationSyntax m => m.Body,
                CS.AccessorDeclarationSyntax a => a.Body,
                CS.LocalFunctionStatementSyntax f => f.Body,
                _ => null,
            };
            // A function with no value to return gets a return step at the end of its body.
            SyntaxList<CS.StatementSyntax> Ended(SyntaxList<CS.StatementSyntax> statements) =>
                fn.ReturnsVoid && originalBlock is not null ? statements.Add(BodyEnd(originalBlock, fn)) : statements;
            switch (visited)
            {
                case CS.AnonymousFunctionExpressionSyntax lambda when lambda.Block is { } block:
                    return lambda.WithBlock(Framed(name, Ended(block.Statements)));
                case CS.BaseMethodDeclarationSyntax m when m.Body is { } body:
                    return m.WithBody(Framed(name, Ended(body.Statements)));
                case CS.BaseMethodDeclarationSyntax m when m.ExpressionBody is { } e && originalBody is not null:
                    return m.WithExpressionBody(null).WithSemicolonToken(default).WithBody(Framed(name, FromExpression(originalBody.Expression, e.Expression, fn)));
                case CS.AccessorDeclarationSyntax a when a.Body is { } body:
                    return a.WithBody(Framed(name, Ended(body.Statements)));
                case CS.AccessorDeclarationSyntax a when a.ExpressionBody is { } e && originalBody is not null:
                    return a.WithExpressionBody(null).WithSemicolonToken(default).WithBody(Framed(name, FromExpression(originalBody.Expression, e.Expression, fn)));
                case CS.LocalFunctionStatementSyntax f when f.Body is { } body:
                    return f.WithBody(Framed(name, Ended(body.Statements)));
                case CS.LocalFunctionStatementSyntax f when f.ExpressionBody is { } e && originalBody is not null:
                    return f.WithExpressionBody(null).WithSemicolonToken(default).WithBody(Framed(name, FromExpression(originalBody.Expression, e.Expression, fn)));
            }
            return visited;
        }

        /// <summary><c>=> e</c> as statements: a trace of the parameters, then the expression.</summary>
        private SyntaxList<CS.StatementSyntax> FromExpression(CS.ExpressionSyntax original, CS.ExpressionSyntax visited, IMethodSymbol fn)
        {
            var line = LineOf(original);
            CS.StatementSyntax statement;
            if (visited is CS.ThrowExpressionSyntax t) statement = CSF.ThrowStatement(t.Expression);
            else if (fn.ReturnsVoid) statement = CSF.ExpressionStatement(visited);
            else if (fn.ReturnsByRef || fn.ReturnsByRefReadonly || !Boxable(fn.ReturnType)) statement = CSF.ReturnStatement(visited);
            else statement = CSF.ReturnStatement(RetCall(line, visited, fn.ReturnType));
            var vars = Variables(original.SpanStart, fn, null);
            return fn.ReturnsVoid && visited is not CS.ThrowExpressionSyntax
                ? CSF.List(new[] { LineCall(line, vars), statement, LineCall(line, vars, "Done") })
                : CSF.List(new[] { LineCall(line, vars), statement });
        }

        private static CS.BlockSyntax Framed(string name, SyntaxList<CS.StatementSyntax> statements) =>
            CSF.Block(
                CSF.ParseStatement($"{T}.Enter({Microsoft.CodeAnalysis.CSharp.SymbolDisplay.FormatLiteral(name, quote: true)});"),
                CSF.TryStatement(
                    CSF.Block(statements),
                    default,
                    CSF.FinallyClause(CSF.Block(CSF.ParseStatement($"{T}.Leave();")))));
    }

    // ── Visual Basic ────────────────────────────────────────────────────

    private sealed class VisualBasicTracer : VisualBasicSyntaxRewriter
    {
        private const string T = "Global.__MultiCoderTrace";
        private readonly SemanticModel _m;
        private readonly Dictionary<IMethodSymbol, bool> _traceable = new(SymbolEqualityComparer.Default);

        public VisualBasicTracer(SemanticModel model) => _m = model;

        private bool Traceable(IMethodSymbol fn)
        {
            if (_traceable.TryGetValue(fn, out var ok)) return ok;
            ok = !fn.IsAsync
                && fn.MethodKind is not (MethodKind.LambdaMethod or MethodKind.AnonymousFunction or MethodKind.Destructor)
                && !fn.DeclaringSyntaxReferences.Any(r => r.GetSyntax() is VB.MethodStatementSyntax ms
                    && ms.Modifiers.Any(m => m.IsKind(Microsoft.CodeAnalysis.VisualBasic.SyntaxKind.IteratorKeyword)));
            _traceable[fn] = ok;
            return ok;
        }

        private IMethodSymbol? TracedFunction(int position) =>
            _m.GetEnclosingSymbol(position) is IMethodSymbol fn && Traceable(fn) ? fn : null;

        // Every block of statements in VB is a list: method bodies, If, loops, Select Case, Try…
        public override SyntaxList<TNode> VisitList<TNode>(SyntaxList<TNode> list)
        {
            if (typeof(TNode) != typeof(VB.StatementSyntax)) return base.VisitList(list);
            var result = new List<TNode>(list.Count * 2);
            foreach (var item in list)
            {
                var visited = VisitListElement(item);
                if (visited is null) continue;
                if (TraceBefore((VB.StatementSyntax)(SyntaxNode)item) is { } trace) result.Add((TNode)(SyntaxNode)trace);
                if (EarlyEnd((VB.StatementSyntax)(SyntaxNode)item) is { } end) result.Add((TNode)(SyntaxNode)end);
                result.Add(visited);
            }
            return VBF.List(result);
        }

        /// <summary><c>MyBase.New(…)</c> and friends must stay a constructor's first statement.</summary>
        private static bool IsConstructorCall(VB.StatementSyntax s)
        {
            var expression = s switch
            {
                VB.ExpressionStatementSyntax e => e.Expression,
                VB.CallStatementSyntax c => c.Invocation,
                _ => null,
            };
            if (expression is VB.InvocationExpressionSyntax inv) expression = inv.Expression;
            return expression is VB.MemberAccessExpressionSyntax ma
                && string.Equals(ma.Name.Identifier.ValueText, "New", StringComparison.OrdinalIgnoreCase)
                && ma.Expression is VB.MyBaseExpressionSyntax or VB.MyClassExpressionSyntax or VB.MeExpressionSyntax;
        }

        private VB.StatementSyntax? TraceBefore(VB.StatementSyntax s)
        {
            if (s is not VB.ExecutableStatementSyntax || s is VB.LabelStatementSyntax || s is VB.EmptyStatementSyntax || IsConstructorCall(s)) return null;
            if (TracedFunction(s.SpanStart) is not { } fn) return null;
            return LineCall(LineOf(s), Variables(s.SpanStart, fn));
        }

        /// <summary><c>Return</c> or <c>Exit Sub</c> from a Sub: a return step first.</summary>
        private VB.StatementSyntax? EarlyEnd(VB.StatementSyntax s)
        {
            var leaves = s is VB.ReturnStatementSyntax { Expression: null }
                || s.IsKind(Microsoft.CodeAnalysis.VisualBasic.SyntaxKind.ExitSubStatement)
                || s.IsKind(Microsoft.CodeAnalysis.VisualBasic.SyntaxKind.ExitPropertyStatement);
            if (!leaves || TracedFunction(s.SpanStart) is not { } fn || !fn.ReturnsVoid) return null;
            return LineCall(LineOf(s), Variables(s.SpanStart, fn), "Done");
        }

        private static VB.StatementSyntax LineCall(int line, List<(string Name, string Expr)> vars, string call = "Line")
        {
            var text = vars.Count == 0
                ? $"{T}.{call}({line})"
                : $"{T}.{call}({line}, New String() {{{string.Join(", ", vars.Select(v => "\"" + v.Name + "\""))}}}, New Object() {{{string.Join(", ", vars.Select(v => v.Expr))}}})";
            return VBF.ParseExecutableStatement(text);
        }

        /// <summary>
        /// The function's parameters and the locals declared before this point. VB initialises
        /// every local, so there is no definite assignment to check.
        /// </summary>
        private List<(string Name, string Expr)> Variables(int position, IMethodSymbol fn)
        {
            var found = new List<(int Order, string Name, string Expr)>();
            foreach (var symbol in _m.LookupSymbols(position))
            {
                if (symbol.IsImplicitlyDeclared || !SymbolEqualityComparer.Default.Equals(symbol.ContainingSymbol, fn)) continue;
                switch (symbol)
                {
                    case IParameterSymbol p when Boxable(p.Type):
                        found.Add((p.Ordinal - 10_000, p.Name, "[" + p.Name + "]"));
                        break;
                    case ILocalSymbol l when Boxable(l.Type):
                        var at = l.Locations.FirstOrDefault(x => x.IsInSource)?.SourceSpan.Start ?? int.MaxValue;
                        if (at >= position) continue;
                        found.Add((at, l.Name, "[" + l.Name + "]"));
                        break;
                }
            }
            var vars = found.OrderBy(f => f.Order).Select(f => (f.Name, f.Expr)).ToList();
            if (ShowsThis(fn)) vars.Insert(0, ("Me", "Me"));
            return vars;
        }

        public override SyntaxNode? VisitReturnStatement(VB.ReturnStatementSyntax node)
        {
            var visited = (VB.ReturnStatementSyntax)base.VisitReturnStatement(node)!;
            if (node.Expression is null || visited.Expression is null) return visited;
            if (TracedFunction(node.SpanStart) is not { } fn || fn.ReturnsVoid || !Boxable(fn.ReturnType)) return visited;
            var typeArgument = Nameable(fn.ReturnType) ? "(Of " + fn.ReturnType.ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat) + ")" : "";
            var call = VBF.InvocationExpression(
                VBF.ParseExpression($"{T}.Ret{typeArgument}"),
                VBF.ArgumentList(VBF.SeparatedList<VB.ArgumentSyntax>(new VB.ArgumentSyntax[]
                {
                    VBF.SimpleArgument(VBF.ParseExpression(LineOf(node).ToString(System.Globalization.CultureInfo.InvariantCulture))),
                    VBF.SimpleArgument(visited.Expression),
                })));
            return visited.WithExpression(call);
        }

        public override SyntaxNode? VisitMethodBlock(VB.MethodBlockSyntax node) => Function(node, base.VisitMethodBlock(node));
        public override SyntaxNode? VisitConstructorBlock(VB.ConstructorBlockSyntax node) => Function(node, base.VisitConstructorBlock(node));
        public override SyntaxNode? VisitOperatorBlock(VB.OperatorBlockSyntax node) => Function(node, base.VisitOperatorBlock(node));
        public override SyntaxNode? VisitAccessorBlock(VB.AccessorBlockSyntax node) => Function(node, base.VisitAccessorBlock(node));

        private SyntaxNode? Function(VB.MethodBlockBaseSyntax original, SyntaxNode? visited)
        {
            if (visited is not VB.MethodBlockBaseSyntax block) return visited;
            if (_m.GetDeclaredSymbol(original) is not IMethodSymbol fn || !Traceable(fn)) return visited;
            var statements = block.Statements;
            var leading = statements.TakeWhile(IsConstructorCall).ToList();
            var body = statements.Skip(leading.Count).ToList();
            // A Sub (or a setter, a constructor) gets a return step at its end.
            if (fn.ReturnsVoid)
                body.Add(LineCall(LineOf(original.EndBlockStatement), Variables(original.EndBlockStatement.SpanStart, fn), "Done"));
            var tryBlock = ((VB.TryBlockSyntax)VBF.ParseExecutableStatement($"Try\nFinally\n{T}.Leave()\nEnd Try\n"))
                .WithStatements(VBF.List(body));
            var framed = new List<VB.StatementSyntax>(leading)
            {
                VBF.ParseExecutableStatement($"{T}.Enter(\"{FrameName(fn, vb: true).Replace("\"", "\"\"")}\")"),
                tryBlock,
            };
            return block.WithStatements(VBF.List(framed));
        }
    }
}
