/**
 * How a run ended, in words for the status line and the last line of the output: why it stopped,
 * not just an exit code. The worker says what it saw (`EndReason`); Stop, the time limit and the
 * output limit are the page's own doing.
 */
import type { RunOutcome } from './runner/host';
import { OUTPUT_MAX_CHARS, OUTPUT_MAX_LINES } from './runner/protocol';

const SHORT = 80;

function short(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length <= SHORT ? one : one.slice(0, SHORT - 1) + '…';
}

const onLine = (line?: number) => (line ? ` on line ${line}` : '');

export interface Ending {
  /** For the status line: a long message is shortened. */
  text: string;
  /** The same in full, for the output and errors panes. */
  full: string;
  ok: boolean;
  /** An error the program (or its compiler or runtime) reported, not Stop or a limit. */
  error: boolean;
}

export function describeEnding(outcome: RunOutcome, time: string, timeLimitMs = 0): Ending {
  const shortText = describe(outcome, time, timeLimitMs, short);
  const full = describe(outcome, time, timeLimitMs, (s) => s.replace(/\s+/g, ' ').trim());
  const r = outcome.reason;
  const error = outcome.ended === 'crashed' || (!outcome.ended && !!r && (r.kind === 'exception' || r.kind === 'compile' || r.kind === 'crash'));
  return { text: shortText.text, full: full.text, ok: shortText.ok, error };
}

function describe(outcome: RunOutcome, time: string, timeLimitMs: number, short: (s: string) => string): { text: string; ok: boolean } {
  switch (outcome.ended) {
    case 'stopped':
      return { text: `Stopped: you pressed Stop after ${time}`, ok: false };
    case 'timeout':
      return { text: `Stopped: the program reached the ${(timeLimitMs / 1000).toFixed(0)} s time limit`, ok: false };
    case 'limit':
      return { text: `Stopped: the program printed too much (over ${OUTPUT_MAX_CHARS.toLocaleString()} characters or ${OUTPUT_MAX_LINES.toLocaleString()} lines)`, ok: false };
    case 'crashed':
      return { text: `The runtime failed: ${short(outcome.error ?? 'unknown error')}`, ok: false };
  }
  const r = outcome.reason;
  if (!r) return outcome.exitCode === 0 ? { text: `Finished in ${time}`, ok: true } : { text: `Ended with exit code ${outcome.exitCode} after ${time}`, ok: false };
  switch (r.kind) {
    case 'ok':
      return { text: `Finished in ${time}`, ok: true };
    case 'exception':
      return { text: `Error${onLine(r.line)}: ${r.name}${r.message ? ` (${short(r.message)})` : ''} · ${time}`, ok: false };
    case 'exit':
      return { text: `The program ended itself with exit code ${r.code} after ${time}`, ok: false };
    case 'compile':
      return { text: `Did not compile: ${r.errors} error${r.errors === 1 ? '' : 's'}${r.line ? ` (the first on line ${r.line})` : ''}`, ok: false };
    case 'crash':
      return { text: `${short(r.message)} · ${time}`, ok: false };
    case 'trace-limit':
      return { text: `Stopped: the trace recorded its limit of ${r.steps.toLocaleString()} steps · ${time}`, ok: false };
  }
}
