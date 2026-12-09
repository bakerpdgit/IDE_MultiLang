"""The page, as Coder's tkinter sees it in MultiCoder's Python worker.

pythoncoder and miniboard block the worker on shared memory whenever tkinter
asks the page something (a widget's size, the clicks since it last looked, a
message box's answer). MultiCoder has no SharedArrayBuffer (the embed must work
on pages that cannot send the isolation headers), so nothing here ever waits
for the page:

- drawing goes out as it is made (`flush`), and delays really pass (`sleep_sync`
  spins the worker), so an animation is seen as it happens;
- sizes are worked out here (`query`): the screen is a fixed 1366x768, and a
  widget's size comes from the same pack / grid / place rules the page lays the
  window out with, approximately (`_Layout`);
- a message box or a prompt (turtle's textinput, simpledialog) is answered from
  the Test Input, as input() is (`dialog_sync`): every input comes up front;
- clicks and keys reach Python only between its statements, through `poll`,
  which the worker fills while it runs the window's event loop after the
  program's last line. mainloop() and done() therefore return at once (the
  bootstrap, setup.ts, makes them), and the worker keeps the window working.
"""

import json as _json
import sys as _sys

import _ide

mode = 'sync'

SCREEN = {'w': 1366, 'h': 768}


def flush(ops):
    _ide.tk_flush(ops)


def poll():
    return _ide.tk_poll()


def sleep_sync(ms, interruptible=False):
    _ide.tk_sleep(ms)


def should_stop():
    return False


# ── Questions about the window ─────────────────────────────────────────────

def query(payload):
    try:
        q = _json.loads(str(payload))
    except ValueError:
        return None
    kind = q.get('q')
    if kind == 'screen':
        return _json.dumps(SCREEN)
    if kind == 'geom':
        tk = _sys.modules.get('tkinter')
        widget = tk._app.widgets.get(q.get('w')) if tk is not None else None
        if widget is None:
            return None
        return _json.dumps(_Layout(tk).geom(widget))
    return None


def _num(value, default=0.0):
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


class _Layout:
    """Tk's geometry managers, roughly: enough for winfo_width() to be right.

    Sizes are worked out from the top: a window's size is its wm geometry, or
    what its contents ask for, and each slave gets the share of its master that
    pack, grid or place would give it. Requested sizes of text widgets are
    estimates (a 9pt character is about 7px wide and 15px high).
    """

    CHAR_W = 7
    LINE_H = 15

    def __init__(self, tk):
        self.tk = tk
        self.req_cache = {}
        self.boxes = {}

    # what a widget asks for
    def _o(self, w, name, default=0):
        if name not in w._spec:
            return default
        try:
            v = w._o(name)
        except Exception:
            return default
        return default if v in (None, '') else v

    def _px(self, w, name, default=0):
        v = self._o(w, name, None)
        if v is None:
            return default
        try:
            return self.tk._fpx(v)
        except Exception:
            return default

    def frame(self, w):
        return self._px(w, 'borderwidth') + self._px(w, 'highlightthickness')

    def req(self, w):
        key = id(w)
        if key not in self.req_cache:
            self.req_cache[key] = (0, 0)  # a cycle reads as nothing
            self.req_cache[key] = self._req(w)
        return self.req_cache[key]

    def _req(self, w):
        tk = self.tk
        cls = getattr(w, '_class', '')
        b = self.frame(w)
        slaves = [s for s in getattr(w, '_slaves', []) if s._manager in ('pack', 'grid') and not s._destroyed]
        if slaves:
            prop = getattr(w, '_propagate', {'pack': True, 'grid': True})
            manager = slaves[0]._manager
            if prop.get(manager, True):
                inner = self._pack_req(slaves) if manager == 'pack' else self._grid_req(w, slaves)
                return (inner[0] + 2 * b, inner[1] + 2 * b)
        if cls == 'Canvas':
            return (self._px(w, 'width', 378) + 2 * b, self._px(w, 'height', 265) + 2 * b)
        if isinstance(w, (tk.Tk, tk.Toplevel)):
            width, height = self._px(w, 'width'), self._px(w, 'height')
            return (width or 200, height or 200)
        if cls in ('Frame', 'Labelframe', 'TFrame', 'TLabelframe', 'Panedwindow', 'TPanedwindow', 'TNotebook'):
            return (max(1, self._px(w, 'width') + 2 * b), max(1, self._px(w, 'height') + 2 * b))
        if cls in ('Scrollbar', 'TScrollbar'):
            vertical = str(self._o(w, 'orient', 'vertical')).startswith('v')
            return (17, 40) if vertical else (40, 17)
        if cls in ('Text',):
            return (int(_num(self._o(w, 'width', 80), 80)) * self.CHAR_W + 2 * b + 4,
                    int(_num(self._o(w, 'height', 24), 24)) * self.LINE_H + 2 * b + 4)
        if cls in ('Listbox',):
            return (int(_num(self._o(w, 'width', 20), 20)) * self.CHAR_W + 2 * b + 4,
                    int(_num(self._o(w, 'height', 10), 10)) * self.LINE_H + 2 * b + 4)
        if cls in ('Entry', 'TEntry', 'Spinbox', 'TSpinbox', 'TCombobox'):
            return (int(_num(self._o(w, 'width', 20), 20)) * self.CHAR_W + 2 * b + 4, 21)
        if cls in ('Scale', 'TScale'):
            length = self._px(w, 'length', 100)
            vertical = str(self._o(w, 'orient', 'vertical')).startswith('v')
            return (40, length) if vertical else (length, 40)
        # Labels, buttons and the like: their text (or the width they are given, in characters).
        text = str(self._o(w, 'text', '') or '')
        lines = text.split('\n') if text else ['']
        chars = max(len(line) for line in lines)
        given = self._o(w, 'width', 0)
        if given not in (0, '0'):
            chars = int(_num(given, chars))
        given_h = self._o(w, 'height', 0)
        rows = int(_num(given_h, len(lines))) if given_h not in (0, '0') else len(lines)
        padx = self._px(w, 'padx', 1)
        pady = self._px(w, 'pady', 1)
        extra = 6 if 'button' in cls.lower() else 2
        return (max(1, chars * self.CHAR_W + 2 * (b + padx) + extra),
                max(1, rows * self.LINE_H + 2 * (b + pady) + extra))

    def _slave_req(self, s):
        w, h = self.req(s)
        o = s._mopts or {}
        w += 2 * int(o.get('ipadx', 0) or 0)
        h += 2 * int(o.get('ipady', 0) or 0)
        return w, h

    @staticmethod
    def _pads(o):
        px = o.get('padx') or [0, 0]
        py = o.get('pady') or [0, 0]
        return px[0] + px[1], py[0] + py[1]

    def _pack_req(self, slaves):
        # Tk's packer, backwards: each slave needs its own size along its side
        # plus whatever the slaves after it need in the space beside it.
        need_w = need_h = 0
        for s in reversed(slaves):
            w, h = self._slave_req(s)
            px, py = self._pads(s._mopts)
            if s._mopts['side'] in ('top', 'bottom'):
                need_w = max(need_w, w + px)
                need_h += h + py
            else:
                need_h = max(need_h, h + py)
                need_w += w + px
        return (need_w, need_h)

    def _tracks(self, master, slaves, which):
        start_key, span_key = ('column', 'columnspan') if which == 'column' else ('row', 'rowspan')
        conf = getattr(master, '_grid_conf', {}).get(which, {})
        sizes = {}
        for s in slaves:
            if s._mopts[span_key] != 1:
                continue
            w, h = self._slave_req(s)
            px, py = self._pads(s._mopts)
            need = w + px if which == 'column' else h + py
            i = s._mopts[start_key]
            sizes[i] = max(sizes.get(i, 0), need)
        count = 0
        for s in slaves:
            count = max(count, s._mopts[start_key] + s._mopts[span_key])
        for i in conf:
            count = max(count, int(i) + 1) if conf[i].get('weight') or conf[i].get('minsize') else count
        tracks = []
        for i in range(count):
            c = conf.get(i, {})
            tracks.append([max(sizes.get(i, 0), int(c.get('minsize', 0) or 0)) + int(c.get('pad', 0) or 0),
                           int(c.get('weight', 0) or 0)])
        return tracks

    def _grid_req(self, master, slaves):
        cols = self._tracks(master, slaves, 'column')
        rows = self._tracks(master, slaves, 'row')
        return (sum(t[0] for t in cols), sum(t[0] for t in rows))

    # where everything goes
    def geom(self, widget):
        tk = self.tk
        top = widget
        while top is not None and not isinstance(top, (tk.Tk, tk.Toplevel)):
            top = top.master
        if top is None:
            w, h = self.req(widget)
            return self._result(widget, (0, 0, w, h), 0, (0, 0))
        size = top._wm.get('size') if hasattr(top, '_wm') else None
        tw, th = (int(size[0]), int(size[1])) if size else self.req(top)
        pos = top._wm.get('pos', [0, 0]) if hasattr(top, '_wm') else [0, 0]
        self.boxes = {id(top): (0, 0, max(1, tw), max(1, th))}
        self._arrange(top)
        box = self.boxes.get(id(widget))
        if box is None:
            w, h = self.req(widget)
            return self._result(widget, (0, 0, w, h), 0, (0, 0))
        root_x, root_y = box[0] + pos[0], box[1] + pos[1]
        m = widget._manager
        return self._result(widget, box, 1 if (widget is top or m in ('pack', 'grid', 'place')) else 0, (root_x, root_y))

    def _result(self, widget, box, mapped, root):
        x, y, w, h = box
        rw, rh = self.req(widget)
        parent = widget._geo_master if getattr(widget, '_geo_master', None) is not None and widget._manager else None
        if parent is not None and id(parent) in self.boxes:
            px, py = self.boxes[id(parent)][:2]
            x, y = x - px, y - py
        return {'w': max(1, int(round(w))), 'h': max(1, int(round(h))), 'x': int(round(x)), 'y': int(round(y)),
                'rx': int(round(root[0])), 'ry': int(round(root[1])), 'm': mapped,
                'rw': max(1, int(rw)), 'rh': max(1, int(rh))}

    def _arrange(self, master):
        bx, by, bw, bh = self.boxes[id(master)]
        b = self.frame(master)
        inner = (bx + b, by + b, max(0, bw - 2 * b), max(0, bh - 2 * b))
        slaves = [s for s in getattr(master, '_slaves', []) if not s._destroyed and s._manager]
        packed = [s for s in slaves if s._manager == 'pack']
        gridded = [s for s in slaves if s._manager == 'grid']
        if packed:
            self._arrange_pack(inner, packed)
        if gridded:
            self._arrange_grid(master, inner, gridded)
        for s in slaves:
            if s._manager == 'place':
                self._arrange_place(inner, s)
        for s in slaves:
            if id(s) in self.boxes:
                self._arrange(s)

    def _fit(self, s, cell):
        """The slave's box inside the cell it was given, by fill / sticky and anchor."""
        cx, cy, cw, ch = cell
        o = s._mopts
        px, py = o.get('padx') or [0, 0], o.get('pady') or [0, 0]
        cx, cy = cx + px[0], cy + py[0]
        cw, ch = max(0, cw - px[0] - px[1]), max(0, ch - py[0] - py[1])
        rw, rh = self._slave_req(s)
        if s._manager == 'pack':
            fill = o.get('fill', 'none')
            fx, fy = fill in ('x', 'both'), fill in ('y', 'both')
            anchor = o.get('anchor', 'center') or 'center'
        else:
            sticky = o.get('sticky', '') or ''
            fx, fy = 'e' in sticky and 'w' in sticky, 'n' in sticky and 's' in sticky
            anchor = ''.join(c for c in 'ns' if c in sticky) + ''.join(c for c in 'ew' if c in sticky)
            anchor = anchor or 'center'
        if anchor == 'center':
            anchor = ''
        w = cw if fx else min(rw, cw)
        h = ch if fy else min(rh, ch)
        x = cx if 'w' in anchor else cx + cw - w if 'e' in anchor else cx + (cw - w) / 2
        y = cy if 'n' in anchor else cy + ch - h if 's' in anchor else cy + (ch - h) / 2
        return (x, y, w, h)

    def _arrange_pack(self, inner, slaves):
        x, y, w, h = inner
        for i, s in enumerate(slaves):
            side = s._mopts['side']
            sw, sh = self._slave_req(s)
            px, py = self._pads(s._mopts)
            rest = slaves[i:]
            if side in ('top', 'bottom'):
                need = sum(self._slave_req(r)[1] + self._pads(r._mopts)[1] for r in rest if r._mopts['side'] in ('top', 'bottom'))
                grow = [r for r in rest if r._mopts['side'] in ('top', 'bottom') and r._mopts.get('expand')]
                ph = sh + py
                if s._mopts.get('expand') and grow:
                    ph += max(0, h - need) / len(grow)
                ph = min(ph, h)
                cell = (x, y if side == 'top' else y + h - ph, w, ph)
                if side == 'top':
                    y += ph
                h -= ph
            else:
                need = sum(self._slave_req(r)[0] + self._pads(r._mopts)[0] for r in rest if r._mopts['side'] in ('left', 'right'))
                grow = [r for r in rest if r._mopts['side'] in ('left', 'right') and r._mopts.get('expand')]
                pw = sw + px
                if s._mopts.get('expand') and grow:
                    pw += max(0, w - need) / len(grow)
                pw = min(pw, w)
                cell = (x if side == 'left' else x + w - pw, y, pw, h)
                if side == 'left':
                    x += pw
                w -= pw
            self.boxes[id(s)] = self._fit(s, cell)

    @staticmethod
    def _spread(tracks, room):
        sizes = [t[0] for t in tracks]
        weight = sum(t[1] for t in tracks)
        extra = room - sum(sizes)
        if weight and extra:
            for i, t in enumerate(tracks):
                if t[1]:
                    sizes[i] = max(0, sizes[i] + extra * t[1] / weight)
        starts, at = [], 0
        for size in sizes:
            starts.append(at)
            at += size
        return starts, sizes

    def _arrange_grid(self, master, inner, slaves):
        x, y, w, h = inner
        cols = self._tracks(master, slaves, 'column')
        rows = self._tracks(master, slaves, 'row')
        cstart, csize = self._spread(cols, w)
        rstart, rsize = self._spread(rows, h)
        # With no weights, the grid sits in the middle of its master (Tk's grid anchor).
        cx = x + max(0, (w - sum(csize)) / 2)
        cy = y + max(0, (h - sum(rsize)) / 2)
        for s in slaves:
            o = s._mopts
            c, r = o['column'], o['row']
            c2, r2 = min(len(csize), c + o['columnspan']), min(len(rsize), r + o['rowspan'])
            if c >= len(csize) or r >= len(rsize):
                continue
            cell = (cx + cstart[c], cy + rstart[r], sum(csize[c:c2]), sum(rsize[r:r2]))
            self.boxes[id(s)] = self._fit(s, cell)

    def _arrange_place(self, inner, s):
        x, y, w, h = inner
        o = s._mopts
        rw, rh = self.req(s)
        width = (o.get('width') or 0) + (o.get('relwidth') or 0) * w if (o.get('width') is not None or o.get('relwidth') is not None) else rw
        height = (o.get('height') or 0) + (o.get('relheight') or 0) * h if (o.get('height') is not None or o.get('relheight') is not None) else rh
        ax = x + (o.get('x') or 0) + (o.get('relx') or 0) * w
        ay = y + (o.get('y') or 0) + (o.get('rely') or 0) * h
        anchor = o.get('anchor', 'nw') or 'nw'
        if anchor == 'center':
            anchor = ''
        if 'e' in anchor:
            ax -= width
        elif 'w' not in anchor:
            ax -= width / 2
        if 's' in anchor:
            ay -= height
        elif 'n' not in anchor:
            ay -= height / 2
        self.boxes[id(s)] = (ax, ay, width, height)


# ── Message boxes and prompts: answered from the Test Input ───────────────

def _say(text):
    _sys.stdout.write(text)
    _sys.stdout.flush()


def _read_answer(prompt):
    """The next line of the Test Input, shown after `prompt` as input() would show it."""
    if prompt:
        _say(prompt if prompt[-1:].isspace() else prompt + ' ')
    line = _sys.stdin.readline()
    if not line:
        _say('\n[No more lines in the Test Input: the dialog was cancelled]\n')
        return None
    if line.endswith('\n'):
        line = line[:-1]
    _ide.echo(line + '\n')
    return line


def _heading(spec):
    title = str(spec.get('title') or '')
    message = str(spec.get('message') or spec.get('prompt') or '')
    detail = str(spec.get('detail') or '')
    text = message + ('\n' + detail if detail else '')
    return ('[%s] ' % title if title else '') + text


def dialog_sync(payload):
    try:
        spec = _json.loads(str(payload))
    except ValueError:
        return None
    kind = spec.get('kind')
    if kind == 'message':
        buttons = [str(b) for b in spec.get('buttons') or ['ok']]
        default = str(spec.get('default') or buttons[0])
        if len(buttons) == 1:
            _say(_heading(spec) + '\n')
            return _json.dumps(buttons[0])
        line = _read_answer('%s (%s)' % (_heading(spec), '/'.join(buttons)))
        if line is None:
            return _json.dumps('cancel' if 'cancel' in buttons else default)
        said = line.strip().lower()
        for b in buttons:
            if said == b.lower():
                return _json.dumps(b)
        for b in buttons:
            if said and b.lower().startswith(said[0]):
                return _json.dumps(b)
        return _json.dumps(default)
    if kind == 'string':
        line = _read_answer(_heading(spec))
        return None if line is None else _json.dumps(line)
    if kind == 'file':
        line = _read_answer(_heading(spec) or 'File name:')
        if line is None or not line.strip():
            return None
        return _json.dumps(line.strip())
    # A colour chooser has nothing sensible to read: it is cancelled.
    return None
