// The Python behind a tkinter or turtle run, as text: pythoncoder's tkinter package (drawn in the
// page by src/ide/tk/renderer.ts), CPython 3.13's own Lib/turtle.py, unmodified (its licence is in
// its header), and MultiCoder's own `_coder_tk_host`. Imported only by the worker, and only for a
// program that imports tkinter or turtle, so it is a chunk of its own (about 650 KB) that other
// programs never load.
import initSource from './python/tkinter/__init__.py?raw';
import colorsSource from './python/tkinter/_colors.py?raw';
import svgSource from './python/tkinter/_coder_svg.py?raw';
import constantsSource from './python/tkinter/constants.py?raw';
import ttkSource from './python/tkinter/ttk.py?raw';
import messageboxSource from './python/tkinter/messagebox.py?raw';
import simpledialogSource from './python/tkinter/simpledialog.py?raw';
import filedialogSource from './python/tkinter/filedialog.py?raw';
import colorchooserSource from './python/tkinter/colorchooser.py?raw';
import commondialogSource from './python/tkinter/commondialog.py?raw';
import fontSource from './python/tkinter/font.py?raw';
import scrolledtextSource from './python/tkinter/scrolledtext.py?raw';
import imagetkSource from './python/tkinter/_pil_imagetk.py?raw';
import turtleSource from './python/turtle.py?raw';
import hostSource from './python/_coder_tk_host.py?raw';

/**
 * By path under TK_DIR (setup.ts). LF only: a Windows checkout has CRLF, and written out in text
 * mode on Windows every `\r\n` becomes `\r\r\n`, which ends a backslash continuation early.
 */
export const TK_FILES: Record<string, string> = Object.fromEntries(
  Object.entries(rawFiles()).map(([path, text]) => [path, text.replace(/\r\n/g, '\n')]),
);

function rawFiles(): Record<string, string> {
  return {
    'tkinter/__init__.py': initSource,
    'tkinter/_colors.py': colorsSource,
    'tkinter/_coder_svg.py': svgSource,
    'tkinter/constants.py': constantsSource,
    'tkinter/ttk.py': ttkSource,
    'tkinter/messagebox.py': messageboxSource,
    'tkinter/simpledialog.py': simpledialogSource,
    'tkinter/filedialog.py': filedialogSource,
    'tkinter/colorchooser.py': colorchooserSource,
    'tkinter/commondialog.py': commondialogSource,
    'tkinter/font.py': fontSource,
    'tkinter/scrolledtext.py': scrolledtextSource,
    'tkinter/_pil_imagetk.py': imagetkSource,
    'turtle.py': turtleSource,
    '_coder_tk_host.py': hostSource,
  };
}
