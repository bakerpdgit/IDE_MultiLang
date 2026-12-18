import java.lang.reflect.*;
import java.util.*;

/**
 * Writes the member list the editor suggests from after a Java dot (src/ide/complete/javaMembers.json),
 * by reflection over a desktop JDK: public members, inherited ones included, with generic types.
 * Run through scripts/make-java-members.mjs. Only classes a beginner meets, and only members TeaVM's
 * class library is likely to have; Scanner is the injected one's (src/workers/java/javaSupport.ts).
 */
public class JavaMembers {
    static final String[] CLASSES = {
        "java.lang.String", "java.lang.StringBuilder", "java.lang.Math", "java.lang.Integer", "java.lang.Double",
        "java.lang.Long", "java.lang.Character", "java.lang.Boolean", "java.lang.Object", "java.lang.System",
        "java.io.PrintStream", "java.util.Scanner", "java.util.ArrayList", "java.util.List", "java.util.LinkedList",
        "java.util.HashMap", "java.util.TreeMap", "java.util.Map", "java.util.Map$Entry", "java.util.HashSet",
        "java.util.TreeSet", "java.util.Set", "java.util.ArrayDeque", "java.util.Deque", "java.util.Queue",
        "java.util.Stack", "java.util.PriorityQueue", "java.util.Arrays", "java.util.Collections", "java.util.Random",
        "java.util.Iterator", "java.util.Collection", "java.lang.Iterable",
    };
    static final Set<String> SCANNER = Set.of("hasNext", "hasNextLine", "next", "nextLine", "nextInt", "nextLong",
        "nextDouble", "nextFloat", "nextBoolean", "hasNextInt", "hasNextDouble", "close");
    static final Set<String> SKIP = Set.of("wait", "notify", "notifyAll", "getClass", "spliterator", "parallelStream",
        "describeConstable", "resolveConstantDesc", "transform", "chars", "codePoints", "repeat");

    public static void main(String[] args) throws Exception {
        var out = new StringBuilder("{\n");
        var first = true;
        for (var name : CLASSES) {
            var c = Class.forName(name);
            var key = name.substring(name.lastIndexOf('.') + 1).replace('$', '.');
            var params = Arrays.stream(c.getTypeParameters()).map(TypeVariable::getName).toList();
            var rows = new TreeSet<String>();
            for (var f : c.getFields()) {
                rows.add(row(f.getName(), "f", Modifier.isStatic(f.getModifiers()), type(f.getGenericType()), f.getName()));
            }
            for (var m : c.getMethods()) {
                if (SKIP.contains(m.getName()) || m.isSynthetic() || m.isBridge() || m.isAnnotationPresent(Deprecated.class)) continue;
                if (name.equals("java.util.Scanner") && !SCANNER.contains(m.getName())) continue;
                // Object's members only on Object itself and String, not on every class.
                if (m.getDeclaringClass() == Object.class && !key.equals("Object") && !Set.of("equals", "toString", "hashCode").contains(m.getName())) continue;
                var ps = new StringJoiner(", ", "(", ")");
                for (var p : m.getGenericParameterTypes()) ps.add(type(p));
                rows.add(row(m.getName(), "m", Modifier.isStatic(m.getModifiers()), type(m.getGenericReturnType()), m.getName() + ps));
            }
            out.append(first ? "" : ",\n").append("  ").append(q(key)).append(": {\"params\": [");
            out.append(String.join(", ", params.stream().map(JavaMembers::q).toList())).append("], \"members\": [\n    ");
            out.append(String.join(",\n    ", rows)).append("\n  ]}");
            first = false;
        }
        System.out.print(out.append("\n}\n"));
    }

    static String row(String n, String kind, boolean st, String ret, String sig) {
        return "[" + q(n) + ", " + q(kind) + ", " + (st ? 1 : 0) + ", " + q(ret) + ", " + q(sig) + "]";
    }

    /** A type as a student writes it: no package names. */
    static String type(Type t) {
        return t.getTypeName().replaceAll("\\b(?:[a-z]\\w*\\.)+([A-Z])", "$1").replace('$', '.');
    }

    static String q(String s) {
        return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }
}
