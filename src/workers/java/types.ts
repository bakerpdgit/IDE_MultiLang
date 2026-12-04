/** The few jcoder types the ported Java pipeline uses. */
export type DiagnosticSeverity = 'error' | 'warning' | 'info'

export interface CompilerDiagnostic {
  id: string
  severity: DiagnosticSeverity
  message: string
  /** Path of the source file, or null for whole-compilation diagnostics. */
  file: string | null
  /** 1-based. */
  line: number
  column: number
  endLine: number
  endColumn: number
}

export type RunnerPhase = 'loading-runtime' | 'loading-classlib' | 'ready' | 'compiling' | 'generating' | 'running' | 'idle' | 'error'

/** Flush the program's console output once this much has gathered. */
export const STDOUT_FLUSH_THRESHOLD = 4096

/** Where public/runtimes/teavm/ is served, set by the worker from the page's base. */
export let RUNTIME_BASE_PATH = '/runtimes/teavm/'
export function setRuntimeBasePath(url: string): void {
  RUNTIME_BASE_PATH = url
}
