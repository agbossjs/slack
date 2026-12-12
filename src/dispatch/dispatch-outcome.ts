/** What became of one Slack payload. */
export enum DispatchOutcome {
  /** The pause was answered by this payload. */
  Resumed = "resumed",
  /** The pause was already answered (a retry, a second click, another listener won). */
  Duplicate = "duplicate",
  /** Nothing to do: not a payload for a pause, an unknown button, a reply the interpreter cannot read. */
  Ignored = "ignored",
  /** No such open pause (or a button not bound to it). */
  Unknown = "unknown",
  /** The person, the team or the message is not allowed to answer. */
  Forbidden = "forbidden",
  /** Something failed that a retry may mend; nothing was recorded. */
  Failed = "failed",
}

/** Outcomes worth remembering: the same payload need not be looked at again. */
export const isSettled = (outcome: DispatchOutcome): boolean =>
  outcome === DispatchOutcome.Resumed ||
  outcome === DispatchOutcome.Duplicate ||
  outcome === DispatchOutcome.Forbidden;
