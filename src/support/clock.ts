import type { Clock } from "@agboss/core";

/**
 * The time this package reads and waits on: the application's runtime clock (never the business
 * clock, which `testWith` and evals pin to arbitrary dates, so a replay window read on it would
 * refuse every request). In production both are one clock.
 */
export type SlackClock = Pick<Clock, "now" | "sleep">;
