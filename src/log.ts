/**
 * openclaw-psyche-flow — shared host-log adapter.
 *
 * Every log line in the plugin goes through a Logger supplied by the host (or a no-op for
 * standalone use), so there is one destination and no direct console writes anywhere.
 */
/** Host logger surface; every level is optional (the SDK may omit any of them). */
export interface LogSink {
  debug?: (message: string) => void;
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
}

/** A resolved logger: all four levels are callable. */
export type Logger = Required<LogSink>;

/**
 * Wrap a host logger: prefix every line with `psyche-flow:` and swallow any throw from the sink —
 * logging is best-effort and must never break registration or a hook.
 */
export function createLog(sink?: LogSink): Logger {
  const emit = (level: keyof LogSink, message: string): void => {
    try {
      sink?.[level]?.call(sink, `psyche-flow: ${message}`);
    } catch {
      // A broken host logger must not take down the plugin.
    }
  };
  return {
    debug: (message) => emit('debug', message),
    info: (message) => emit('info', message),
    warn: (message) => emit('warn', message),
    error: (message) => emit('error', message),
  };
}

/** Silent logger for standalone instances and tests that do not inspect log output. */
export const noopLog: Logger = createLog();
