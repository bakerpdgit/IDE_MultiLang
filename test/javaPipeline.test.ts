import { describe, expect, it, vi } from 'vitest'
import { ConsoleSink, InputBridge, explainRuntimeError } from '../src/workers/java/javaPipeline'
import { END_OF_INPUT, END_OF_LINE, MAX_LINE_CHARS, REQUEST_CHAR } from '../src/workers/java/javaSupport'
import { STDOUT_FLUSH_THRESHOLD } from '../src/workers/java/types'
import { COMMAND_CHAR } from '../src/workers/java/javaFileSystem'
import { FileBridge } from '../src/workers/java/fileBridge'

/**
 * The Java half of the input bridge, transcribed from the `hostReadLine` method
 * in `SCANNER_SOURCE`.
 *
 * Keeping a copy here is the point of these tests: the two halves live in
 * different languages and can only be checked against each other by running
 * them together. If the Java changes and this does not, these tests stop being
 * evidence — so the loop below should be kept a literal translation.
 */
function javaReadLine(bridge: InputBridge, clock: () => number): string | null {
  bridge.interceptStderr(REQUEST_CHAR)
  let text = ''
  while (text.length < MAX_LINE_CHARS) {
    const c = bridge.currentTimeMillis(clock)
    if (c === END_OF_LINE) return text
    if (c === END_OF_INPUT) return null
    if (c < 0 || c > 65535) return null
    text += String.fromCharCode(c)
  }
  return text
}

/** A clock far beyond the 0..65535 range, as a real one always is. */
const realClock = () => 1_700_000_000_000

describe('InputBridge', () => {
  it('hands a line across, character by character', () => {
    const bridge = new InputBridge(() => 'Ada')
    expect(javaReadLine(bridge, realClock)).toBe('Ada')
  })

  it('distinguishes an empty line from end of input', () => {
    expect(javaReadLine(new InputBridge(() => ''), realClock)).toBe('')
    expect(javaReadLine(new InputBridge(() => null), realClock)).toBeNull()
  })

  it('reads several lines in order', () => {
    const lines = ['first', 'second', 'third']
    const bridge = new InputBridge(() => lines.shift() ?? null)
    expect(javaReadLine(bridge, realClock)).toBe('first')
    expect(javaReadLine(bridge, realClock)).toBe('second')
    expect(javaReadLine(bridge, realClock)).toBe('third')
    expect(javaReadLine(bridge, realClock)).toBeNull()
  })

  it('carries non-ASCII text', () => {
    const bridge = new InputBridge(() => 'café 日本')
    expect(javaReadLine(bridge, realClock)).toBe('café 日本')
  })

  it('gives the program the real clock when no line is being read', () => {
    const bridge = new InputBridge(() => 'x')
    expect(bridge.currentTimeMillis(realClock)).toBe(realClock())
    // …and again once a line has been fully consumed.
    expect(javaReadLine(bridge, realClock)).toBe('x')
    expect(bridge.currentTimeMillis(realClock)).toBe(realClock())
  })

  it('only intercepts the request marker, passing other characters through', () => {
    const bridge = new InputBridge(() => 'unused')
    expect(bridge.interceptStderr('A'.charCodeAt(0))).toBe(false)
    expect(bridge.interceptStderr(10)).toBe(false)
    expect(bridge.interceptStderr(REQUEST_CHAR)).toBe(true)
  })

  it('does not ask for a line until the program requests one', () => {
    const readLine = vi.fn(() => 'Ada')
    const bridge = new InputBridge(readLine)
    bridge.currentTimeMillis(realClock)
    bridge.interceptStderr('x'.charCodeAt(0))
    expect(readLine).not.toHaveBeenCalled()
    bridge.interceptStderr(REQUEST_CHAR)
    expect(readLine).toHaveBeenCalledTimes(1)
  })

  it('stays at end of input once it is reached', () => {
    const bridge = new InputBridge(() => null)
    expect(javaReadLine(bridge, realClock)).toBeNull()
    expect(javaReadLine(bridge, realClock)).toBeNull()
  })
})

/**
 * The Java half of the filesystem bridge, transcribed from `JCoderFs` in
 * `utils/javaFileSystem`. As with `javaReadLine` above, keeping it a literal
 * translation is what makes these tests evidence that the two agree.
 */
function javaSend(bridge: InputBridge, clock: () => number, command: string, text?: string): string | null {
  bridge.interceptStderr(COMMAND_CHAR)
  for (const character of command) bridge.interceptStderr(character.charCodeAt(0))
  bridge.interceptStderr(10)
  if (text !== undefined) {
    for (const character of text) bridge.interceptStderr(character.charCodeAt(0))
  }
  let reply = ''
  while (reply.length < MAX_LINE_CHARS) {
    const c = bridge.currentTimeMillis(clock)
    if (c === END_OF_LINE) return reply
    if (c === END_OF_INPUT) return null
    if (c < 0 || c > 65535) return null
    reply += String.fromCharCode(c)
  }
  return reply
}

describe('the filesystem bridge', () => {
  const bridgeOver = (files: Array<{ path: string; text: string }>) => {
    const store = new FileBridge(
      files.map(f => ({ path: f.path, bytes: new TextEncoder().encode(f.text) })))
    return { bridge: new InputBridge(() => null, store), store }
  }

  it('reads a file the program asks for', () => {
    const { bridge } = bridgeOver([{ path: '/demo.txt', text: 'alpha\nbeta\n' }])
    expect(javaSend(bridge, realClock, 'R /demo.txt')).toBe('alpha\nbeta\n')
  })

  it('reports a missing file as absent', () => {
    const { bridge } = bridgeOver([])
    expect(javaSend(bridge, realClock, 'R /nope.txt')).toBeNull()
  })

  it('writes text that follows the command line', () => {
    const { bridge, store } = bridgeOver([])
    const text = 'first\nsecond\n'
    expect(javaSend(bridge, realClock, `W ${text.length} /out.txt`, text)).toBe('ok')
    expect(store.read('/out.txt')).toBe(text)
  })

  it('writes text containing anything at all, thanks to the length prefix', () => {
    const { bridge, store } = bridgeOver([])
    // Newlines and the protocol's own control characters must survive.
    const text = `a\nbcd\n`
    expect(javaSend(bridge, realClock, `W ${text.length} /odd.txt`, text)).toBe('ok')
    expect(store.read('/odd.txt')).toBe(text)
  })

  it('writes an empty file without waiting for text', () => {
    const { bridge, store } = bridgeOver([])
    expect(javaSend(bridge, realClock, 'W 0 /empty.txt')).toBe('ok')
    expect(store.read('/empty.txt')).toBe('')
  })

  it('interleaves console input and file access', () => {
    const store = new FileBridge([
      { path: '/demo.txt', bytes: new TextEncoder().encode('from file') }])
    const lines = ['typed']
    const bridge = new InputBridge(() => lines.shift() ?? null, store)
    expect(javaReadLine(bridge, realClock)).toBe('typed')
    expect(javaSend(bridge, realClock, 'R /demo.txt')).toBe('from file')
    expect(javaReadLine(bridge, realClock)).toBeNull()
  })

  it('leaves ordinary stderr text alone', () => {
    const { bridge } = bridgeOver([])
    expect(bridge.interceptStderr('x'.charCodeAt(0))).toBe(false)
    expect(bridge.interceptStderr(10)).toBe(false)
  })

  it('answers absent for every command when there is no filesystem', () => {
    // The UI-thread host runs without one.
    const bridge = new InputBridge(() => null)
    expect(javaSend(bridge, realClock, 'R /demo.txt')).toBeNull()
  })
})

describe('explainRuntimeError', () => {
  // The left-hand strings are the exact messages observed from the WasmGC
  // runtime; if TeaVM rewords one, the corresponding test starts failing and
  // the student silently loses the explanation.
  const observed: Array<[string, string]> = [
    ['array element access out of bounds', 'java.lang.ArrayIndexOutOfBoundsException'],
    ['dereferencing a null pointer', 'java.lang.NullPointerException'],
    ['divide by zero', 'java.lang.ArithmeticException'],
    ['divide result unrepresentable', 'java.lang.ArithmeticException'],
    ['requested new array is too large', 'java.lang.NegativeArraySizeException'],
    ['Maximum call stack size exceeded', 'java.lang.StackOverflowError'],
  ]

  for (const [message, exception] of observed) {
    it(`names ${exception} for "${message}"`, () => {
      const explained = explainRuntimeError(new Error(message))
      expect(explained).toContain(exception)
      expect(explained).toContain('cannot be caught here')
      // The original wording stays, so the message is still searchable.
      expect(explained).toContain(message)
    })
  }

  it('names the exception from what the Throwable told the host', () => {
    // The JS side only ever sees an opaque object; the name comes from the
    // `takeStackTrace` import, which is why it is passed in separately.
    const explained = explainRuntimeError(new Error('(could not fetch message)'), {
      className: 'java.lang.ArrayIndexOutOfBoundsException',
      frames: [{ className: 'Main', method: 'main', file: 'Main.java', line: 7 }],
    })
    expect(explained).toBe(
      'Exception in thread "main" java.lang.ArrayIndexOutOfBoundsException\n'
      + '\tat Main.main(Main.java:7)')
  })

  it('does not repeat TeaVM\'s "could not fetch message" at the student', () => {
    // That string means getMessage() was null, which for a bounds check is
    // simply true. Printing it reads as a failure of the tool.
    const explained = explainRuntimeError(new Error('(could not fetch message)'), {
      className: 'java.lang.NullPointerException', frames: [],
    })
    expect(explained).toBe('Exception in thread "main" java.lang.NullPointerException')
  })

  it('keeps a real message after the name', () => {
    const explained = explainRuntimeError(new Error('broken badly'), {
      className: 'java.lang.IllegalStateException', frames: [],
    })
    expect(explained).toBe('Exception in thread "main" java.lang.IllegalStateException: broken badly')
  })

  it('hides the plumbing a student did not write', () => {
    const explained = explainRuntimeError(new Error('/ by zero'), {
      className: 'java.lang.ArithmeticException',
      frames: [
        // The stack is captured inside the constructor chain…
        { className: 'java.lang.Throwable', method: '<init>', file: 'TThrowable.java', line: 86 },
        { className: 'java.lang.RuntimeException', method: '<init>', file: 'TRuntimeException.java', line: 33 },
        // …then jcoder's injected Scanner, then TeaVM's own entry plumbing.
        { className: 'Scanner', method: 'nextInt', file: 'Scanner.java', line: 240 },
        { className: 'Main', method: 'main', file: 'Main.java', line: 4 },
        { className: 'org.teavm.runtime.Fiber', method: 'start', file: 'Fiber.java', line: 347 },
      ],
    })
    expect(explained).toBe(
      'Exception in thread "main" java.lang.ArithmeticException: / by zero\n'
      + '\tat Main.main(Main.java:4)')
  })

  it('keeps a constructor the student actually wrote', () => {
    // Only the *leading* constructor chain is the exception building itself.
    const explained = explainRuntimeError(new Error('bad'), {
      className: 'MyError',
      frames: [
        { className: 'java.lang.Throwable', method: '<init>', file: 'TThrowable.java', line: 86 },
        { className: 'Main', method: 'main', file: 'Main.java', line: 2 },
        { className: 'Board', method: '<init>', file: 'Board.java', line: 9 },
      ],
    })
    expect(explained).toContain('\tat Board.<init>(Board.java:9)')
  })

  it('does not mistake a thrown exception for a machine trap', () => {
    // The message matches the divide-by-zero pattern, but it is a real
    // exception a student threw and is perfectly catchable.
    const explained = explainRuntimeError(new Error('divide by zero'), {
      className: 'java.lang.IllegalStateException', frames: [],
    })
    expect(explained).toBe('Exception in thread "main" java.lang.IllegalStateException: divide by zero')
    expect(explained).not.toContain('cannot be caught')
  })

  it('still explains a trap, which carries no name at all', () => {
    const explained = explainRuntimeError(new Error('requested new array is too large'), null)
    expect(explained).toContain('java.lang.NegativeArraySizeException')
    expect(explained).toContain('cannot be caught here')
  })

  it('leaves a real Java exception alone', () => {
    const explained = explainRuntimeError(new Error('java.io.IOException: boom'))
    expect(explained).toBe('Exception in thread "main" java.io.IOException: boom')
    expect(explained).not.toContain('cannot be caught')
  })

  it('starts like Java, whatever happened', () => {
    for (const message of ['dereferencing a null pointer', 'something unheard of']) {
      expect(explainRuntimeError(new Error(message))).toMatch(/^Exception in thread "main" /)
    }
  })
})

describe('ConsoleSink', () => {
  it('buffers until a newline, then emits the whole line', () => {
    const emit = vi.fn()
    const sink = new ConsoleSink(emit)
    for (const ch of 'hi') sink.putChar(ch.charCodeAt(0))
    expect(emit).not.toHaveBeenCalled()
    sink.putChar(10)
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith('hi\n')
  })

  it('emits a prompt with no newline when flushed explicitly', () => {
    const emit = vi.fn()
    const sink = new ConsoleSink(emit)
    for (const ch of 'Name? ') sink.putChar(ch.charCodeAt(0))
    expect(emit).not.toHaveBeenCalled()
    sink.flush()
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith('Name? ')
  })

  it('does nothing when flushed with an empty buffer', () => {
    const emit = vi.fn()
    new ConsoleSink(emit).flush()
    expect(emit).not.toHaveBeenCalled()
  })

  it('flushes on its own once the buffer is full', () => {
    const emit = vi.fn()
    const sink = new ConsoleSink(emit)
    for (let i = 0; i < STDOUT_FLUSH_THRESHOLD; i++) sink.putChar(65)
    expect(emit).toHaveBeenCalledTimes(1)
    expect((emit.mock.calls[0][0] as string)).toHaveLength(STDOUT_FLUSH_THRESHOLD)
  })
})
