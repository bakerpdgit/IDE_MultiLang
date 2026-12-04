import { createLogger, type Logger } from 'vite';

/**
 * Vite's logger, less one known warning: web-tree-sitter's Emscripten loader uses `eval` for a
 * grammar's inline JavaScript, which the Java grammar has none of. Worker builds do not pass their
 * logs through `onLog`, so this is the one place it can be filtered.
 */
export function quietLogger(): Logger {
  const logger = createLogger();
  const warn = logger.warn.bind(logger);
  logger.warn = (msg, options) => {
    if (msg.includes('[EVAL]') && msg.includes('web-tree-sitter')) return;
    warn(msg, options);
  };
  return logger;
}
