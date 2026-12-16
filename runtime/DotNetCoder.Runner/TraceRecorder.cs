using System.Collections;
using System.Globalization;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;

namespace DotNetCoder;

/// <summary>
/// Thrown out of a traced program once it has taken as many steps as a trace records. It derives
/// from <see cref="Exception"/>, so a student's <c>catch (Exception)</c> can catch it, but every
/// later step throws it again, so it still ends the program.
/// </summary>
public sealed class TraceLimitException : Exception
{
    public TraceLimitException() : base("The trace step limit was reached.") { }
}

/// <summary>
/// Records a traced run (see <see cref="TraceRewriter"/>): one snapshot of every frame's variables
/// per statement, in the shape of src/ide/trace/format.ts. The traced program calls it through
/// delegates kept in <see cref="AppContext"/> data (see <see cref="Install"/>), so the program needs
/// no reference to this assembly.
///
/// Steps leave as they are recorded, a JSON array at a time, through <c>send</c> (the host's
/// <c>traceSteps</c>), so a run that is stopped still leaves its trace. Objects keep one id for the
/// whole run. With breakpoints, nothing is recorded until a breakpoint line is reached. Static
/// fields of the program's types appear as a "Statics" frame, first in every step.
/// </summary>
internal sealed class TraceRecorder
{
    internal const string LineKey = "MultiCoder.Trace.Line";
    internal const string EnterKey = "MultiCoder.Trace.Enter";
    internal const string LeaveKey = "MultiCoder.Trace.Leave";
    internal const string ReturnKey = "MultiCoder.Trace.Return";
    internal const string EndKey = "MultiCoder.Trace.End";

    private const int MaxItems = 60;
    private const int MaxObjects = 400;
    private const int MaxString = 200;

    private sealed class Frame
    {
        public Frame(string func) => Func = func;
        public string Func { get; }
        public string[]? Names;
        public object?[]? Values;
        /// <summary>The line of its last step.</summary>
        public int LastLine;
    }

    private const int SendEvery = 200;
    private const long SendEveryMs = 100;

    private readonly int _max;
    private readonly bool _vb;
    private readonly Assembly _user;
    private readonly Func<int> _outChars;
    private readonly Func<string, bool> _send;
    private readonly HashSet<int> _breakpoints;
    private readonly List<Frame> _stack = new();
    private readonly List<string> _pending = new();
    private readonly System.Diagnostics.Stopwatch _sinceSend = System.Diagnostics.Stopwatch.StartNew();
    private readonly Dictionary<object, int> _ids = new(ReferenceEqualityComparer.Instance);
    private readonly List<(string Name, FieldInfo Field)> _statics;
    private int _count;
    private bool _started;
    /// <summary>The host's size budget is spent: the program runs on unrecorded.</summary>
    private bool _off;
    private int _lastLine;
    private string? _lastBody;

    public bool Truncated { get; private set; }
    /// <summary>Steps run before the first breakpoint, unrecorded.</summary>
    public int Skipped { get; private set; }

    public TraceRecorder(int maxSteps, bool vb, Assembly user, Func<int> outChars, Func<string, bool> send, IEnumerable<int>? breakpoints = null)
    {
        _max = maxSteps;
        _vb = vb;
        _user = user;
        _outChars = outChars;
        _send = send;
        _breakpoints = new HashSet<int>(breakpoints ?? []);
        _started = _breakpoints.Count == 0;
        _statics = FindStatics(user);
    }

    /// <summary>
    /// The static fields worth showing: those of the entry point's own type (initialised before the
    /// program starts) and of types the runtime may initialise whenever it likes (beforefieldinit),
    /// so reading them never runs a static constructor earlier than the program would. Constants and
    /// compiler-generated fields are left out.
    /// </summary>
    private static List<(string, FieldInfo)> FindStatics(Assembly user)
    {
        var found = new List<(string, FieldInfo)>();
        Type[] types;
        try
        {
            types = user.GetTypes();
        }
        catch (ReflectionTypeLoadException e)
        {
            types = e.Types.Where(t => t is not null).ToArray()!;
        }
        var entry = user.EntryPoint?.DeclaringType;
        foreach (var type in types)
        {
            if (type.Name.Contains('<') || type.Name.StartsWith("__", StringComparison.Ordinal) || type.IsGenericTypeDefinition) continue;
            if (type.IsDefined(typeof(CompilerGeneratedAttribute), false) && type != entry) continue;
            if (type != entry && (type.Attributes & TypeAttributes.BeforeFieldInit) == 0) continue;
            foreach (var field in type.GetFields(BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly))
            {
                if (field.IsLiteral || field.Name.Contains('<') || field.Name.StartsWith("__", StringComparison.Ordinal)) continue;
                if (field.IsDefined(typeof(CompilerGeneratedAttribute), false)) continue;
                found.Add(($"{type.Name}.{FieldName(field)}", field));
            }
        }
        return found;
    }

    /// <summary>Hands the program its five entry points; <see cref="Uninstall"/> takes them back.</summary>
    public void Install()
    {
        AppContext.SetData(LineKey, new Action<int, string[]?, object?[]?>(Line));
        AppContext.SetData(EnterKey, new Action<string>(f => _stack.Add(new Frame(f))));
        AppContext.SetData(LeaveKey, new Action(() => { if (_stack.Count > 0) _stack.RemoveAt(_stack.Count - 1); }));
        AppContext.SetData(ReturnKey, new Action<int, object?>((line, value) => Record(line, "return", "returns " + Describe(value))));
        AppContext.SetData(EndKey, new Action<int, string[]?, object?[]?>(End));
    }

    public static void Uninstall()
    {
        foreach (var key in new[] { LineKey, EnterKey, LeaveKey, ReturnKey, EndKey }) AppContext.SetData(key, null);
    }

    private void Line(int line, string[]? names, object?[]? values)
    {
        // Top-level statements have no method of their own to enter.
        if (_stack.Count == 0) _stack.Add(new Frame("Main"));
        var top = _stack[^1];
        top.Names = names;
        top.Values = values;
        top.LastLine = line;
        Record(line, "line", null);
    }

    /// <summary>
    /// A function with no value to return, returning, with its variables as they are now. Line 0
    /// is the end of top-level statements: the frame's last line, noted as the program's end.
    /// </summary>
    private void End(int line, string[]? names, object?[]? values)
    {
        if (_stack.Count == 0) _stack.Add(new Frame("Main"));
        var top = _stack[^1];
        var at = line > 0 ? line : top.LastLine;
        if (at <= 0) return;
        top.Names = names;
        top.Values = values;
        Record(at, "return", line > 0 ? null : "end");
    }

    /// <summary>The last step again, marked as where an uncaught exception ended the run.</summary>
    public void Exception(string message)
    {
        if (_lastBody is null || Truncated || _off) return;
        Add(Step(_lastLine, "exception", _lastBody, _outChars(), message));
    }

    /// <summary>Sends what is waiting; the summary that goes in the run's result.</summary>
    public string Finish()
    {
        Send();
        return "{\"truncated\":" + (Truncated ? "true" : "false") + ",\"skipped\":" + Skipped.ToString(CultureInfo.InvariantCulture) + "}";
    }

    private void Add(string step)
    {
        _pending.Add(step);
        _count++;
        if (_pending.Count >= SendEvery || _sinceSend.ElapsedMilliseconds >= SendEveryMs) Send();
    }

    private void Send()
    {
        _sinceSend.Restart();
        if (_pending.Count == 0) return;
        var json = "[" + string.Join(",", _pending) + "]";
        _pending.Clear();
        if (!_send(json)) _off = true;
    }

    private void Record(int line, string ev, string? note)
    {
        if (_off) return;
        if (!_started)
        {
            if (!_breakpoints.Contains(line))
            {
                Skipped++;
                return;
            }
            _started = true;
        }
        if (_count >= _max)
        {
            Truncated = true;
            throw new TraceLimitException();
        }
        var snapshot = new Snapshot(this);
        var frames = new List<(string Func, List<(string, Value)> Vars)>();
        if (_statics.Count > 0)
        {
            var vars = new List<(string, Value)>();
            foreach (var (name, field) in _statics)
            {
                object? value;
                try
                {
                    value = field.GetValue(null);
                }
                catch
                {
                    continue;
                }
                vars.Add((name, snapshot.Ref(value)));
            }
            frames.Add(("Statics", vars));
        }
        foreach (var frame in _stack)
        {
            var vars = new List<(string, Value)>();
            if (frame.Names is not null && frame.Values is not null)
            {
                for (var i = 0; i < frame.Names.Length && i < frame.Values.Length; i++) vars.Add((frame.Names[i], snapshot.Ref(frame.Values[i])));
            }
            frames.Add((frame.Func, vars));
        }
        var body = Body(frames, snapshot.Heap);
        _lastLine = line;
        _lastBody = body;
        Add(Step(line, ev, body, _outChars(), note));
    }

    private static string Step(int line, string ev, string body, int outChars, string? note)
    {
        var sb = new StringBuilder();
        sb.Append("{\"line\":").Append(line).Append(",\"event\":\"").Append(ev).Append("\",").Append(body);
        sb.Append(",\"out\":").Append(outChars);
        if (note is not null) sb.Append(",\"note\":").Append(JsonSerializer.Serialize(note));
        sb.Append('}');
        return sb.ToString();
    }

    // ── Values and the heap ──────────────────────────────────────────────

    private readonly record struct Value(int Id, string T, string V)
    {
        public bool IsRef => Id > 0;
    }

    private sealed class HeapObject
    {
        public HeapObject(string t) => T = t;
        public string T { get; }
        public List<Value>? Items;
        public List<(Value, Value)>? Entries;
        public List<(string, Value)>? Attrs;
        public int More;
    }

    private static string Body(List<(string Func, List<(string, Value)> Vars)> frames, Dictionary<int, HeapObject> heap)
    {
        using var buffer = new MemoryStream();
        using (var w = new Utf8JsonWriter(buffer))
        {
            // Written as the inside of an object: "frames":[…],"heap":{…}
            w.WriteStartObject();
            w.WriteStartArray("frames");
            foreach (var (func, vars) in frames)
            {
                w.WriteStartObject();
                w.WriteString("func", func);
                w.WriteStartArray("vars");
                foreach (var (name, value) in vars)
                {
                    w.WriteStartArray();
                    w.WriteStringValue(name);
                    WriteValue(w, value);
                    w.WriteEndArray();
                }
                w.WriteEndArray();
                w.WriteEndObject();
            }
            w.WriteEndArray();
            w.WriteStartObject("heap");
            foreach (var (id, obj) in heap)
            {
                w.WriteStartObject(id.ToString(CultureInfo.InvariantCulture));
                w.WriteString("t", obj.T);
                if (obj.Items is not null)
                {
                    w.WriteStartArray("items");
                    foreach (var v in obj.Items) WriteValue(w, v);
                    w.WriteEndArray();
                }
                if (obj.Entries is not null)
                {
                    w.WriteStartArray("entries");
                    foreach (var (k, v) in obj.Entries)
                    {
                        w.WriteStartArray();
                        WriteValue(w, k);
                        WriteValue(w, v);
                        w.WriteEndArray();
                    }
                    w.WriteEndArray();
                }
                if (obj.Attrs is not null)
                {
                    w.WriteStartArray("attrs");
                    foreach (var (name, v) in obj.Attrs)
                    {
                        w.WriteStartArray();
                        w.WriteStringValue(name);
                        WriteValue(w, v);
                        w.WriteEndArray();
                    }
                    w.WriteEndArray();
                }
                if (obj.More > 0) w.WriteNumber("more", obj.More);
                w.WriteEndObject();
            }
            w.WriteEndObject();
            w.WriteEndObject();
        }
        var json = Encoding.UTF8.GetString(buffer.ToArray());
        return json[1..^1];
    }

    private static void WriteValue(Utf8JsonWriter w, Value v)
    {
        w.WriteStartObject();
        if (v.IsRef)
        {
            w.WriteString("k", "r");
            w.WriteNumber("id", v.Id);
        }
        else
        {
            w.WriteString("k", "p");
            w.WriteString("t", v.T);
            w.WriteString("v", v.V);
        }
        w.WriteEndObject();
    }

    private sealed class Snapshot
    {
        private readonly TraceRecorder _r;
        public readonly Dictionary<int, HeapObject> Heap = new();

        public Snapshot(TraceRecorder r) => _r = r;

        public Value Ref(object? v)
        {
            if (_r.Primitive(v) is { } p) return p;
            var obj = v!;
            var ids = _r._ids;
            var known = ids.TryGetValue(obj, out var id);
            if (known && Heap.ContainsKey(id)) return new Value(id, "", "");
            var type = obj.GetType();
            if (Heap.Count >= MaxObjects) return new Value(0, _r.TypeName(type), "…");
            if (!known)
            {
                id = ids.Count + 1;
                ids[obj] = id;
            }
            var box = new HeapObject(_r.TypeName(type));
            Heap[id] = box;
            try
            {
                Fill(box, obj, type);
            }
            catch
            {
                box.Items = new List<Value> { new(0, box.T, "?") };
                box.Entries = null;
                box.Attrs = null;
            }
            return new Value(id, "", "");
        }

        private void Fill(HeapObject box, object obj, Type type)
        {
            if (obj is Array array)
            {
                box.Items = new List<Value>();
                var n = 0;
                foreach (var item in array)
                {
                    if (n++ >= MaxItems) break;
                    box.Items.Add(Ref(item));
                }
                if (array.Length > MaxItems) box.More = array.Length - MaxItems;
                return;
            }
            if (obj is ITuple tuple)
            {
                box.Items = new List<Value>();
                for (var i = 0; i < tuple.Length && i < MaxItems; i++) box.Items.Add(Ref(tuple[i]));
                return;
            }
            if (type.IsGenericType && type.GetGenericTypeDefinition() == typeof(KeyValuePair<,>))
            {
                box.Attrs = new List<(string, Value)>
                {
                    ("Key", Ref(type.GetProperty("Key")!.GetValue(obj))),
                    ("Value", Ref(type.GetProperty("Value")!.GetValue(obj))),
                };
                return;
            }
            if (type.Assembly != _r._user)
            {
                // The framework's own types: their contents rather than their private fields.
                // Enumerating is only safe for the framework's collections: a student's IEnumerable
                // (or a lazy LINQ query) would run their code in the middle of a snapshot.
                if (obj is IDictionary dict)
                {
                    box.Entries = new List<(Value, Value)>();
                    var e = dict.GetEnumerator();
                    var n = 0;
                    while (e.MoveNext())
                    {
                        if (n++ >= MaxItems) break;
                        box.Entries.Add((Ref(e.Key), Ref(e.Value)));
                    }
                    if (dict.Count > MaxItems) box.More = dict.Count - MaxItems;
                    return;
                }
                if (obj is IEnumerable seq && (type.Namespace ?? "").StartsWith("System.Collections", StringComparison.Ordinal))
                {
                    box.Items = new List<Value>();
                    var n = 0;
                    foreach (var item in seq)
                    {
                        if (n++ >= MaxItems) break;
                        box.Items.Add(Ref(item));
                    }
                    if (obj is ICollection c && c.Count > MaxItems) box.More = c.Count - MaxItems;
                    return;
                }
                box.Items = new List<Value> { new(0, box.T, Short(SafeToString(obj))) };
                return;
            }
            // The student's own classes and structs: every field, as declared.
            box.Attrs = new List<(string, Value)>();
            var chain = new List<Type>();
            for (var t = type; t is not null && t.Assembly == _r._user; t = t.BaseType) chain.Add(t);
            chain.Reverse();
            foreach (var t in chain)
            {
                foreach (var field in t.GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly))
                {
                    if (box.Attrs.Count >= MaxItems)
                    {
                        box.More++;
                        continue;
                    }
                    box.Attrs.Add((FieldName(field), Ref(field.GetValue(obj))));
                }
            }
        }
    }

    private static string FieldName(FieldInfo field)
    {
        var name = field.Name;
        // <Name>k__BackingField (auto-properties, records), <Name>i__Field (anonymous types).
        if (name.StartsWith('<'))
        {
            var end = name.IndexOf('>');
            if (end > 1) return name[1..end];
        }
        // VB's auto-property backing field is _Name.
        if (name.StartsWith('_') && field.IsDefined(typeof(CompilerGeneratedAttribute), false)) return name[1..];
        return name;
    }

    private static string Short(string s) => s.Length <= MaxString ? s : s[..(MaxString - 1)] + "…";

    private static string SafeToString(object o)
    {
        try
        {
            return o.ToString() ?? "";
        }
        catch
        {
            return "?";
        }
    }

    /// <summary>A value shown as it is, or null for one that goes in the heap.</summary>
    private Value? Primitive(object? v)
    {
        switch (v)
        {
            case null:
                return new Value(0, "null", _vb ? "Nothing" : "null");
            case string s:
                return new Value(0, TypeName(typeof(string)), Short(Quote(s)));
            case char c:
                return new Value(0, TypeName(typeof(char)), _vb ? Quote(c.ToString()) + "c" : "'" + Escape(c.ToString(), '\'') + "'");
            case bool b:
                return new Value(0, TypeName(typeof(bool)), _vb ? (b ? "True" : "False") : (b ? "true" : "false"));
            case Delegate d:
                return new Value(0, "delegate", d.Method.Name);
            case Type t:
                return new Value(0, "Type", TypeName(t));
            case Exception e:
                return new Value(0, TypeName(e.GetType()), Short(e.Message));
        }
        var type = v.GetType();
        if (type.IsPrimitive || v is decimal) return new Value(0, TypeName(type), Convert.ToString(v, CultureInfo.InvariantCulture) ?? "");
        if (type.IsEnum) return new Value(0, TypeName(type), $"{TypeName(type)}.{v}");
        // DateTime, TimeSpan, Guid, BigInteger, …: the framework's own small values.
        if (type.IsValueType && type.Assembly != _user && v is not ITuple && !(type.IsGenericType && type.GetGenericTypeDefinition() == typeof(KeyValuePair<,>)))
            return new Value(0, TypeName(type), Short(Convert.ToString(v, CultureInfo.InvariantCulture) ?? ""));
        return null;
    }

    private string Quote(string s) => _vb ? "\"" + s.Replace("\"", "\"\"") + "\"" : "\"" + Escape(s, '"') + "\"";

    private static string Escape(string s, char quote)
    {
        var sb = new StringBuilder(s.Length);
        foreach (var c in s)
        {
            switch (c)
            {
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c == quote) sb.Append('\\');
                    sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }

    private string Describe(object? v)
    {
        if (Primitive(v) is { } p) return p.V;
        return TypeName(v!.GetType());
    }

    private static readonly Dictionary<Type, (string Cs, string Vb)> Keywords = new()
    {
        [typeof(int)] = ("int", "Integer"),
        [typeof(long)] = ("long", "Long"),
        [typeof(short)] = ("short", "Short"),
        [typeof(byte)] = ("byte", "Byte"),
        [typeof(sbyte)] = ("sbyte", "SByte"),
        [typeof(uint)] = ("uint", "UInteger"),
        [typeof(ulong)] = ("ulong", "ULong"),
        [typeof(ushort)] = ("ushort", "UShort"),
        [typeof(float)] = ("float", "Single"),
        [typeof(double)] = ("double", "Double"),
        [typeof(decimal)] = ("decimal", "Decimal"),
        [typeof(bool)] = ("bool", "Boolean"),
        [typeof(char)] = ("char", "Char"),
        [typeof(string)] = ("string", "String"),
        [typeof(object)] = ("object", "Object"),
        [typeof(DateTime)] = ("DateTime", "Date"),
    };

    /// <summary>A type as the student would write it: <c>List&lt;int&gt;</c>, <c>List(Of Integer)</c>.</summary>
    private string TypeName(Type t)
    {
        if (Keywords.TryGetValue(t, out var k)) return _vb ? k.Vb : k.Cs;
        if (t.IsArray)
        {
            var commas = new string(',', t.GetArrayRank() - 1);
            return TypeName(t.GetElementType()!) + (_vb ? "(" + commas + ")" : "[" + commas + "]");
        }
        if (Nullable.GetUnderlyingType(t) is { } inner) return TypeName(inner) + "?";
        var name = t.Name;
        if (name.Contains("AnonymousType", StringComparison.Ordinal)) return _vb ? "Anonymous" : "anonymous";
        if (!t.IsGenericType) return name;
        var args = t.GetGenericArguments().Select(TypeName);
        if (name.StartsWith("ValueTuple`", StringComparison.Ordinal)) return "(" + string.Join(", ", args) + ")";
        var tick = name.IndexOf('`');
        if (tick >= 0) name = name[..tick];
        return _vb ? $"{name}(Of {string.Join(", ", args)})" : $"{name}<{string.Join(", ", args)}>";
    }
}
