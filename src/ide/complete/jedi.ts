/**
 * The page's side of the Python completion worker (src/workers/complete.worker.ts): Jedi in a
 * Pyodide of its own. Started a moment after a Python editor is first focused, so a page that never
 * edits Python never loads it, and ended when the language changes or autocomplete is switched off.
 * Until Jedi is ready, or if it cannot load, every request answers null and the editor shows
 * CodeMirror's own suggestions instead.
 */
import completeWorkerUrl from '../../workers/complete.worker.ts?worker&url';
import { startWorker } from '../runner/startWorker';
import type { CompleteRequest, FromCompleteWorker, ToCompleteWorker } from './wire';

/** How long a suggestion may wait for Jedi before the editor shows CodeMirror's own instead. */
const WAIT_MS = 2000;
/** How long after the first focus Jedi starts loading (so it does not compete with the page's own start). */
const START_DELAY_MS = 1500;

export class JediClient {
  private worker: Worker | null = null;
  private ready = false;
  /** It failed to load: not tried again until the page reloads. */
  private failed = false;
  private nextId = 1;
  private waiting = new Map<number, (result: unknown) => void>();
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private files: Record<string, string> = {};
  private lastFiles = '{}';

  constructor(
    private readonly base: string,
    private readonly create: () => Worker = () => startWorker(completeWorkerUrl),
  ) {}

  get isReady(): boolean {
    return this.ready;
  }

  /** Start loading soon, if it is not running already (cheap to call on every focus). */
  startSoon(): void {
    if (this.worker || this.failed || this.startTimer) return;
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      this.start();
    }, START_DELAY_MS);
  }

  private start(): void {
    if (this.worker || this.failed) return;
    let worker: Worker;
    try {
      worker = this.create();
    } catch {
      this.failed = true;
      return;
    }
    this.worker = worker;
    worker.onmessage = (e: MessageEvent<FromCompleteWorker>) => {
      const m = e.data;
      if (m.type === 'ready') this.ready = true;
      else if (m.type === 'error') this.stop(true);
      else if (m.type === 'result') {
        this.waiting.get(m.id)?.(m.result);
        this.waiting.delete(m.id);
      }
    };
    worker.onerror = (e) => {
      e.preventDefault?.();
      this.stop(true);
    };
    this.send({ type: 'init', base: this.base });
    this.send({ type: 'files', files: this.files });
  }

  /** The data files that are Python modules (name → text), so `import helper` completes. Sent only when changed. */
  setFiles(files: Record<string, string>): void {
    const key = JSON.stringify(files);
    if (key === this.lastFiles) return;
    this.lastFiles = key;
    this.files = files;
    if (this.worker) this.send({ type: 'files', files });
  }

  /** Jedi's answer, or null when it is not ready, is overtaken or takes too long. */
  ask(r: Omit<CompleteRequest, 'id'>): Promise<unknown> {
    if (!this.worker || !this.ready) return Promise.resolve(null);
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve(null);
      }, WAIT_MS);
      this.waiting.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      this.send({ type: 'request', request: { id, ...r } });
    });
  }

  /** End the worker (the language changed or autocomplete was switched off; `forGood` when it failed). */
  stop(forGood = false): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
    if (forGood) this.failed = true;
    for (const done of this.waiting.values()) done(null);
    this.waiting.clear();
  }

  private send(m: ToCompleteWorker): void {
    this.worker?.postMessage(m);
  }
}
