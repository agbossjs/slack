import type { SlackClock } from "./clock.js";

/** The result of `work`, or a rejection with `late()` once `limit` has passed on `clock`: `work` is then told by its signal. */
export async function withinLimit<TResult>(
  clock: SlackClock,
  limit: Parameters<SlackClock["sleep"]>[0],
  work: (signal: AbortSignal) => Promise<TResult>,
  late: () => Error,
): Promise<TResult> {
  const over = new AbortController();
  const timeout = clock.sleep(limit, over.signal).then((): never => {
    throw late();
  });
  try {
    return await Promise.race([work(over.signal), timeout]);
  } finally {
    over.abort(); // the timer when `work` won, the work when the timer did
  }
}
