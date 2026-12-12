/**
 * Where the package reports what it set aside. A line is a fixed code and short facts (a status, a
 * count) — never a token, a signing secret, a request body or a message's text.
 */
export interface SlackLogger {
  warn(code: string, facts?: Readonly<Record<string, string | number>>): void;
}

/** An error's class name, safe to log: never its message, which may hold a body or a token. */
export const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : "unknown";

/** The default: says nothing. */
export const SILENT_LOGGER: SlackLogger = {
  warn: () => undefined,
};
