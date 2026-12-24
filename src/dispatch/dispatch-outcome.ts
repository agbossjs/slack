/** What became of one Slack payload. */
export enum DispatchOutcome {
  /** The answer was recorded; a worker continues the run. */
  Resumed = "resumed",
  /** The pause was already answered (a retry, a second click, another listener won). */
  Duplicate = "duplicate",
  /** The pause was closed by something else than an answer: it expired, was cancelled, withdrawn or reassigned. */
  Closed = "closed",
  /** Nothing to do: not a payload for a pause, an unknown button. */
  Ignored = "ignored",
  /** An answer the pause does not take: a reply nobody can read, a decision that is not valid. The pause stays open. */
  NotTaken = "not-taken",
  /** No such open pause (or a button not bound to it). */
  Unknown = "unknown",
  /** The person, the team or the message is not allowed to answer. */
  Forbidden = "forbidden",
  /** Something failed that a retry may mend; the answer is not known to be recorded. */
  Failed = "failed",
  /** It failed for as long as it may be tried: nobody knows whether the answer was recorded, and the person was told so. */
  Unconfirmed = "unconfirmed",
}

/** Outcomes worth remembering: the same payload need not be looked at again. */
export const isSettled = (outcome: DispatchOutcome): boolean =>
  outcome === DispatchOutcome.Resumed ||
  outcome === DispatchOutcome.Duplicate ||
  outcome === DispatchOutcome.Closed ||
  outcome === DispatchOutcome.NotTaken ||
  outcome === DispatchOutcome.Forbidden ||
  outcome === DispatchOutcome.Unconfirmed;
