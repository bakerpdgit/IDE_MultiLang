/**
 * Owns the language workers. One worker per runtime family, created when the language is chosen
 * (so the runtime is loading before Run is pressed) and kept between runs where the runtime is
 * expensive to load. Stop is always `terminate()`: whatever the program is doing — an endless
 * loop, deep recursion, a flood of output — the page is untouched, and a fresh worker is started
 * straight away for the next run.
 */
import type { CompleteAsk, EndReason, FromWorker, RunRequest, ToWorker } from './protocol';
import type { Family } from '../languages';

export interface RunEvents {
  onMessage(m: FromWorker): void;
}

export interface RunOutcome {
  exitCode: number;
  error?: string;
  /** Why the program ended, from its worker (absent when the page ended it). */
  reason?: EndReason;
  /** How the run ended when it did not end by itself. */
  ended?: 'stopped' | 'timeout' | 'limit' | 'crashed';
}

interface Slot {
  worker: Worker;
  ready: boolean;
  fatal?: string;
  /** Status lines while loading, for the toolbar. */
  onStatus?: (s: string) => void;
}

interface Active {
  id: number;
  slot: Slot;
  family: Family;
  resolve(o: RunOutcome): void;
  events: RunEvents;
  timer?: number;
}

export type WorkerFactory = () => Worker;

export class RunnerHost {
  private slots = new Map<Family, Slot>();
  private active: Active | null = null;
  private nextId = 1;
  /** Suggestions asked of a family's worker and not yet answered. */
  private asks = new Map<number, { slot: Slot; resolve: (r: string | null) => void; timer: ReturnType<typeof setTimeout> }>();
  /** Called with loading progress for a family's runtime (shown before any run). */
  onStatus: (family: Family, text: string) => void = () => {};

  constructor(
    private readonly base: string,
    private readonly factories: Record<Family, { create: WorkerFactory; singleUse?: boolean }>,
  ) {}

  get running(): boolean {
    return this.active !== null;
  }

  /** Start loading a family's runtime now, so Run does not wait for it later. */
  prewarm(family: Family): void {
    this.slot(family);
  }

  private slot(family: Family): Slot {
    let s = this.slots.get(family);
    if (s) return s;
    const worker = this.factories[family].create();
    const slot: Slot = { worker, ready: false };
    s = slot;
    worker.onmessage = (e: MessageEvent<FromWorker>) => this.receive(family, slot, e.data);
    worker.onerror = (e) => {
      e.preventDefault?.();
      const msg = e.message || 'the worker could not start';
      slot.fatal = msg;
      if (this.active?.slot === slot) this.end({ exitCode: 1, error: msg, ended: 'crashed' }, true);
      else this.drop(family, slot);
    };
    this.slots.set(family, slot);
    this.send(slot, { type: 'init', base: this.base });
    return slot;
  }

  private send(slot: Slot, m: ToWorker, transfer: Transferable[] = []) {
    slot.worker.postMessage(m, transfer);
  }

  private receive(family: Family, slot: Slot, m: FromWorker) {
    if (m.type === 'completion') {
      this.answer(m.id, m.result);
      return;
    }
    if (m.type === 'ready') {
      slot.ready = true;
      this.onStatus(family, '');
      return;
    }
    if (m.type === 'fatal') {
      slot.fatal = m.error;
      if (this.active?.slot === slot) {
        this.active.events.onMessage({ type: 'err', s: `${m.error}\n` });
        this.end({ exitCode: 1, error: m.error, ended: 'crashed' }, true);
      } else {
        this.onStatus(family, m.error);
        this.drop(family, slot);
      }
      return;
    }
    const a = this.active;
    if (!a || a.slot !== slot) {
      if (m.type === 'status') this.onStatus(family, m.text);
      return;
    }
    if (m.type === 'limit') {
      this.end({ exitCode: 1, ended: 'limit' }, true);
      return;
    }
    if (m.type === 'done') {
      if (m.id !== a.id) return;
      this.end({ exitCode: m.exitCode, error: m.error, reason: m.reason }, !!this.factories[family].singleUse);
      return;
    }
    a.events.onMessage(m);
  }

  run(req: RunRequest, events: RunEvents, timeLimitMs = 0): Promise<RunOutcome> {
    if (this.active) this.stop();
    const family = familyOf(req.lang);
    const slot = this.slot(family);
    // A run goes first: suggestions still being worked out are answered with nothing.
    for (const [id, a] of this.asks) if (a.slot === slot) this.answer(id, null);
    const id = this.nextId++;
    return new Promise<RunOutcome>((resolve) => {
      this.active = { id, slot, family, resolve, events };
      if (timeLimitMs > 0) {
        this.active.timer = window.setTimeout(() => this.end({ exitCode: 1, ended: 'timeout' }, true), timeLimitMs);
      }
      const files = req.files.map((f) => ({ name: f.name, data: f.data.slice() }));
      this.send(slot, { type: 'run', id, ...req, files }, files.map((f) => f.data.buffer as ArrayBuffer));
    });
  }

  /**
   * Ask a family's compiler for suggestions (C# and VB): answered only by a worker that is loaded and
   * not running a program, so a run never waits behind a suggestion and a suggestion never behind a
   * run. Null when it cannot be asked, takes longer than `timeoutMs`, or has nothing to say.
   */
  complete(family: Family, ask: CompleteAsk, timeoutMs = 4000): Promise<string | null> {
    const slot = this.slots.get(family);
    if (!slot || !slot.ready || slot.fatal || this.active?.slot === slot) return Promise.resolve(null);
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.answer(id, null), timeoutMs);
      this.asks.set(id, { slot, resolve, timer });
      this.send(slot, { type: 'complete', id, ...ask });
    });
  }

  private answer(id: number, result: string | null) {
    const a = this.asks.get(id);
    if (!a) return;
    this.asks.delete(id);
    clearTimeout(a.timer);
    a.resolve(result);
  }

  /** Tell the running program something (a tkinter window's clicks and keys). Ignored between runs. */
  tell(m: ToWorker): void {
    if (this.active) this.send(this.active.slot, m);
  }

  /** End the current run now. The worker is thrown away and a new one started. */
  stop(): void {
    if (this.active) this.end({ exitCode: 1, ended: 'stopped' }, true);
  }

  private end(outcome: RunOutcome, discard: boolean) {
    const a = this.active;
    if (!a) return;
    this.active = null;
    if (a.timer) clearTimeout(a.timer);
    if (discard) {
      this.drop(a.family, a.slot);
      // Load the next one now, while the student reads the output.
      this.prewarm(a.family);
    }
    a.resolve(outcome);
  }

  private drop(family: Family, slot: Slot) {
    slot.worker.terminate();
    for (const [id, a] of this.asks) if (a.slot === slot) this.answer(id, null);
    if (this.slots.get(family) === slot) this.slots.delete(family);
  }

  dispose(): void {
    this.stop();
    for (const [f, s] of [...this.slots]) this.drop(f, s);
  }
}

export function familyOf(lang: RunRequest['lang']): Family {
  switch (lang) {
    case 'python':
      return 'python';
    case 'javascript':
      return 'js';
    case 'java':
      return 'java';
    case 'cpp':
      return 'cpp';
    case 'csharp':
    case 'vb':
      return 'dotnet';
  }
}
