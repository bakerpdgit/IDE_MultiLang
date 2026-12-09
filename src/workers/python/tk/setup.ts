/**
 * tkinter and turtle in the Python worker (ported from miniboard's py/tk/setup.ts, itself from
 * pythoncoder). Pyodide has no Tcl/Tk: a program that imports tkinter or turtle gets pythoncoder's
 * own tkinter package, which keeps every widget in Python and has the page draw it
 * (src/ide/tk/renderer.ts), and CPython 3.13's turtle.py runs on top of it unchanged.
 *
 * Nothing waits for the page (no SharedArrayBuffer here): `_coder_tk_host.py` answers sizes and
 * dialogs itself, and mainloop() / done() return at once. Once the program's last line has run,
 * the worker runs the window's event loop a step at a time (`_ide_tk_step`), yielding to its own
 * event loop between steps so the clicks and keys the page posts can arrive.
 *
 * The package is written into /lib/mc_tk, under /lib so that the reused runtime keeps it between
 * runs (the reset drops only modules from outside /lib) and the post-run sweep of /work never
 * offers it back as a file the program made.
 */

export const TK_DIR = '/lib/mc_tk';

// `import tkinter`, `from tkinter import ttk`, `import tkinter.messagebox as mb`, Python 2's
// `import Tkinter`, and the same for turtle (pythoncoder's TKINTER_IMPORT_REGEX / TURTLE_IMPORT_REGEX).
const TKINTER_IMPORT = /^\s*(?:import\s+(?:[\w.]+\s*,\s*)*(?:tkinter|Tkinter)\b|from\s+(?:tkinter|Tkinter)\b)/m;
const TURTLE_IMPORT = /^\s*(?:import\s+(?:[\w.]+\s*,\s*)*turtle\b|from\s+turtle\b)/m;

/** What a program needs: CPython's turtle (on our tkinter), our tkinter alone, or neither. */
export function usesTk(...sources: string[]): 'turtle' | 'tk' | null {
  let tk = false;
  for (const code of sources) {
    const text = code.replace(/\r\n?/g, '\n');
    if (TURTLE_IMPORT.test(text)) return 'turtle';
    if (TKINTER_IMPORT.test(text)) tk = true;
  }
  return tk ? 'tk' : null;
}

/**
 * Run before the program, with the globals `__mc_tk_files__` (JSON of TK_FILES) and
 * `__mc_turtle__` set. Defines `_ide_tk_wants_loop()` (after the program: does a window still
 * need its event loop?), `_ide_tk_step()` (one turn of that loop: the seconds until the next, or
 * -1 when it is over) and `_ide_tk_end()` (however the run ended).
 */
export const TK_SETUP = String.raw`
import sys as _tk_sys, os as _tk_os, json as _tk_json
import importlib as _tk_importlib
import importlib.util as _tk_importlib_util
import py_compile as _tk_py_compile

_tk_root = ${JSON.stringify(TK_DIR)}
for _tk_rel, _tk_src in _tk_json.loads(__mc_tk_files__).items():
    _tk_path = _tk_os.path.join(_tk_root, _tk_rel)
    try:
        with open(_tk_path, encoding='utf-8') as _tk_fh:
            _tk_same = _tk_fh.read() == _tk_src
    except OSError:
        _tk_same = False
    if _tk_same:
        continue
    _tk_os.makedirs(_tk_os.path.dirname(_tk_path), exist_ok=True)
    with open(_tk_path, 'w', encoding='utf-8') as _tk_fh:
        _tk_fh.write(_tk_src)
    # Compiled once, beside the source: imports never write bytecode here (dont_write_bytecode),
    # and turtle.py alone is 145 KB of source.
    try:
        _tk_py_compile.compile(_tk_path, cfile=_tk_importlib_util.cache_from_source(_tk_path), doraise=True)
    except Exception:
        pass
del __mc_tk_files__

# After the program's own folder, as the standard library sits in CPython: a turtle.py of the
# student's own is found first, and fails as it would in IDLE.
while _tk_root in _tk_sys.path:
    _tk_sys.path.remove(_tk_root)
_tk_sys.path.insert(1 if _tk_sys.path and _tk_sys.path[0] in ('', '/work', _tk_os.getcwd()) else 0, _tk_root)

# The reused runtime may hold the last run's windows and timers in these modules.
for _tk_name in list(_tk_sys.modules):
    if _tk_name in ('tkinter', 'Tkinter', 'turtle', '_coder_tk_host', 'PIL.ImageTk') or _tk_name.startswith('tkinter.'):
        del _tk_sys.modules[_tk_name]
_tk_importlib.invalidate_caches()

import tkinter as _coder_tkinter
_tk_sys.modules['Tkinter'] = _coder_tkinter
# time.sleep() flushes the drawing first, so an animation made of sleeps is seen.
_coder_tkinter._coder_patch_sleep()
# A turtle drawing is finished once drawn: the run ends, unless a key, a click or a timer could
# still do something.
_coder_tkinter._app.idle_exit = bool(__mc_turtle__)


def _tk_mainloop(self):
    # The page's clicks and keys cannot reach Python while the program runs, so the loop waits
    # until its last line (pythoncoder's way without JSPI): see _ide_tk_step.
    self.mainloop_called = True
    self.mainloop_deferred = True
    self.flush()


def _tk_wait_until(self, done):
    self.flush()


_coder_tkinter._App.mainloop = _tk_mainloop
_coder_tkinter._App.wait_until = _tk_wait_until

if __mc_turtle__:
    import turtle as _coder_turtle


class _McImageTkFinder:
    """Serves PIL.ImageTk from the package (Pillow's own needs Tcl's C API)."""

    def find_spec(self, name, path=None, target=None):
        if name == 'PIL.ImageTk':
            return _tk_importlib_util.spec_from_file_location('PIL.ImageTk', _tk_os.path.join(_tk_root, 'tkinter', '_pil_imagetk.py'))
        return None


_tk_sys.meta_path[:] = [f for f in _tk_sys.meta_path if type(f).__name__ != '_McImageTkFinder']
_tk_sys.meta_path.insert(0, _McImageTkFinder())


def _ide_tk_wants_loop():
    """After the program: is a window still open that something could happen in?"""
    app = _coder_tkinter._app
    app.flush()
    if not app.roots:
        return False
    if app.mainloop_called and not app.mainloop_deferred:
        return False
    if not app.mainloop_called and not app.has_visible_window():
        return False
    if app.idle_exit and not app.wants_events():
        return False
    app.quit_flag = False
    app.autofocus()
    app.flush()
    return True


def _ide_tk_step():
    """One turn of the window's event loop: seconds until the next turn, or -1 when it is over."""
    app = _coder_tkinter._app
    try:
        app.pump()
    except SystemExit:
        return -1
    except BaseException as e:
        if type(e).__name__ == 'Terminator':
            return -1
        raise
    if not app.roots or app.quit_flag:
        return -1
    if app.idle_exit and not app.wants_events():
        return -1
    app.flush()
    return app.next_delay()


def _ide_tk_end():
    try:
        _coder_tkinter._coder_shutdown()
    except Exception:
        pass
`;
