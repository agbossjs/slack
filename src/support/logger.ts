/**
 * Where the package reports what it set aside. A line is a fixed code and short facts (a status, a
 * count) — never a token, a signing secret, a request body or a message's text.
 */
export interface SlackLogger {
  warn(code: string, facts?: Readonly<Record<string, string | number>>): void;
}

/** The default: says nothing. */
export const SILENT_LOGGER: SlackLogger = {
  warn: () => undefined,
};
