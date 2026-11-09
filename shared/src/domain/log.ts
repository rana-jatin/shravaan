/**
 * The logger every package is handed, and the level filter in front of it.
 *
 * ONE TYPE, NOT FIVE. `Log`, `CapabilityLog`, `TickerLog`, `RunnerLog` and
 * `WatcherLog` were the same function type written out five times, one per
 * module that wanted to take a logger without importing another module for
 * it. They are aliases of this now, kept so nothing had to rename an import.
 *
 * Nothing here writes anywhere. backend/src/server.ts builds the one function
 * that does, and hands it down; this file only decides which lines reach it.
 */

export type Log = (level: string, msg: string, extra?: Record<string, unknown>) => void;

/** Least to most severe. These four are every level the code base uses. */
export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export function isLogLevel(v: string): v is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(v);
}

/**
 * `log`, dropping every line below `min`. With `min` null it is `log` itself,
 * which is what LOG_LEVEL unset has always meant: every line written.
 *
 * A level that is not one of the four is always written. A line this filter
 * cannot rank is safer printed than lost, and the only way to get one is a
 * typo in a call site, which is worth seeing.
 */
export function atLevel(min: LogLevel | null, log: Log): Log {
  if (min === null) return log;
  const floor = LOG_LEVELS.indexOf(min);
  return (level, msg, extra) => {
    if (isLogLevel(level) && LOG_LEVELS.indexOf(level) < floor) return;
    log(level, msg, extra);
  };
}
