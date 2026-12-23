/**
 * A small key-value store in IndexedDB: the code (per language), the Test Input, the files the
 * student chose to keep, and a few settings. Everything is keyed under the problem id, so one
 * browser can hold work for several problems; the standalone site uses "solo".
 *
 * When IndexedDB is unavailable (some private windows), it quietly keeps values in memory.
 */

const DB = 'ide-multilang';
const STORE = 'kv';

export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  /** Changes a value in one transaction, so that two tabs doing it at once cannot lose each other's. */
  update<T>(key: string, fn: (now: T | undefined) => T): Promise<T>;
}

export function memoryStore(): Store {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => m.get(k) as T | undefined,
    set: async (k, v) => void m.set(k, v),
    del: async (k) => void m.delete(k),
    update: async <T>(k: string, fn: (now: T | undefined) => T) => {
      const v = fn(m.get(k) as T | undefined);
      m.set(k, v);
      return v;
    },
  };
}

let shared: Promise<Store> | null = null;

export function openStore(): Promise<Store> {
  shared ??= new Promise<Store>((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(memoryStore());
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB, 1);
    } catch {
      return resolve(memoryStore());
    }
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onerror = () => resolve(memoryStore());
    req.onblocked = () => resolve(memoryStore());
    req.onsuccess = () => {
      const db = req.result;
      const tx = <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) =>
        new Promise<T>((res, rej) => {
          const r = fn(db.transaction(STORE, mode).objectStore(STORE));
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
      resolve({
        get: <T>(k: string) => tx<T>('readonly', (s) => s.get(k) as IDBRequest<T>).catch(() => undefined),
        set: (k, v) => tx('readwrite', (s) => s.put(v, k)).then(() => undefined, () => undefined),
        del: (k) => tx('readwrite', (s) => s.delete(k)).then(() => undefined, () => undefined),
        update: <T>(k: string, fn: (now: T | undefined) => T) => {
          let v: T;
          return new Promise<void>((res, rej) => {
            const t = db.transaction(STORE, 'readwrite');
            const s = t.objectStore(STORE);
            const r = s.get(k);
            r.onsuccess = () => s.put((v = fn(r.result as T | undefined)), k);
            t.oncomplete = () => res();
            t.onerror = t.onabort = () => rej(t.error);
          }).then(() => v, () => v ?? fn(undefined));
        },
      });
    };
  });
  return shared;
}

/** The keys for one problem. */
export const keys = (problemId: string) => ({
  code: (lang: string) => `${problemId}:code:${lang}`,
  lang: `${problemId}:lang`,
  input: `${problemId}:input`,
  files: `${problemId}:files`,
  breakpoints: (lang: string) => `${problemId}:breakpoints:${lang}`,
});

/** Settings shared by every problem. */
export const SETTINGS = {
  filesPanel: 'ui:filesPanel',
  trace: 'ui:trace',
  echo: 'ui:echo',
  historyPanel: 'ui:historyPanel',
  historyKeep: 'ui:historyKeep',
  theme: 'ui:theme',
  traceToolbar: 'ui:traceToolbar',
  /** The output column's share of the width beside a trace (0.15–0.75). */
  traceOutput: 'ui:traceOutput',
} as const;
