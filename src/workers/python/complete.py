"""Autocomplete for the Python editor: Jedi asked about the program's text.

Runs in the completion worker (src/workers/complete.worker.ts), never in a run's worker, and under
native Python in test/pyComplete.test.ts. Jedi only reads the text: nothing in it is run. The
program is /work/main.py, as in a run, and the data files sit beside it, so `import helper`
completes from a helper.py in the Data files panel.
"""

import json

import jedi

ROOT = '/work'
PATH = ROOT + '/main.py'
MAX_ITEMS = 200

_project = None


def _script(code, root=ROOT):
    global _project
    if _project is None or str(_project.path) != root:
        _project = jedi.Project(root, added_sys_path=[root], smart_sys_path=False)
    return jedi.Script(code, path=root + '/main.py', project=_project)


def _first_paragraph(text):
    return (text or '').strip().split('\n\n', 1)[0].strip()[:600]


def complete(code, line, column, root=ROOT):
    """Completions at (line, column), 1-based line and 0-based column, as JSON."""
    try:
        found = _script(code, root).complete(line, column)
    except Exception:
        return '[]'
    items = []
    for c in found:
        name = c.name
        # How much of the name is typed already; private names only once one is begun.
        typed = len(name) - len(c.complete or '')
        if name.startswith('_') and typed == 0:
            continue
        items.append({'name': name, 'kind': c.type})
        if len(items) >= MAX_ITEMS:
            break
    return json.dumps(items)


def describe(code, line, column, name, root=ROOT):
    """One completion's signature and the first paragraph of its docstring, as JSON (or null)."""
    try:
        for c in _script(code, root).complete(line, column):
            if c.name != name:
                continue
            sigs = []
            try:
                sigs = [s.to_string() for s in c.get_signatures()]
            except Exception:
                pass
            doc = ''
            try:
                doc = c.docstring(raw=True)
            except Exception:
                pass
            return json.dumps({'detail': sigs[0] if sigs else c.description, 'doc': _first_paragraph(doc)})
    except Exception:
        pass
    return 'null'
