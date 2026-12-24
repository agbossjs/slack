import { Clock, LogLevel, Logger } from "@agboss/core";
import type { SlackClock } from "./clock.js";
import type { SlackLogger } from "./logger.js";
import type { SlackPauseApp } from "./pause-app.js";

/** What a listener reads of the application's runtime when its options do not say otherwise. */
export interface SlackServicesOptions {
  /** Overrides the application's `Clock`. */
  readonly clock?: SlackClock;
  /** Overrides the application's `Logger`. */
  readonly logger?: SlackLogger;
}

/** The time and the log a listener works with. */
export interface SlackServices {
  readonly clock: SlackClock;
  readonly logger: SlackLogger;
}

/** One line of the application's log: the fixed code and its short facts, never anything of a request. */
const messageOf = (code: string, facts: Readonly<Record<string, string | number>> | undefined) =>
  Object.entries(facts ?? {}).reduce(
    (text, [key, value]) => `${text} ${key}=${String(value)}`,
    code,
  );

/** The application's `Logger` as this package's: entries stamped by `clock`, a failing log never failing a request. */
function loggerOf(logger: Logger, clock: SlackClock): SlackLogger {
  const at =
    (level: LogLevel): SlackLogger["warn"] =>
    (code, facts) => {
      try {
        logger.write({ level, code, message: messageOf(code, facts), time: clock.now() });
      } catch {
        // a log that throws must never fail an answer: the entry is lost, the request is not
      }
    };
  return { warn: at(LogLevel.Warn), error: at(LogLevel.Error), debug: at(LogLevel.Debug) };
}

/**
 * The clock and logger of a listener: the options' own, else the application's (`Clock` is the business
 * clock, the runtime's in production and under `testWith`; pass `clock` to pin it to the runtime's in an eval).
 * Only what an option leaves out is resolved.
 */
export function servicesOf(app: SlackPauseApp, options: SlackServicesOptions): SlackServices {
  const clock = options.clock ?? app.resolve(Clock);
  return { clock, logger: options.logger ?? loggerOf(app.resolve(Logger), clock) };
}
