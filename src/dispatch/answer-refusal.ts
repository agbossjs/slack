import { PauseError, ValidationError } from "@agboss/core";
import { DispatchOutcome } from "./dispatch-outcome.js";

/** How a payload ended, and what the person is told of it (nothing: the card says it, or it was not for a pause). */
export interface Verdict {
  readonly outcome: DispatchOutcome;
  readonly text?: string;
}

export const CLOSED: Verdict = {
  outcome: DispatchOutcome.Duplicate,
  text: "This request is already answered or closed.",
};
export const GONE: Verdict = { ...CLOSED, outcome: DispatchOutcome.Unknown };
export const REFUSED: Verdict = {
  outcome: DispatchOutcome.Forbidden,
  text: "You may not answer this request.",
};
const UNREAD = {
  outcome: DispatchOutcome.NotTaken,
  text: "I could not read that as an answer.",
} satisfies Verdict;
const UNFIT: Verdict = {
  outcome: DispatchOutcome.NotTaken,
  text: "This request does not take that answer.",
};

const REFUSALS = [
  [PauseError.Closed, CLOSED],
  [PauseError.NotPaused, CLOSED],
  [PauseError.UnknownPause, GONE],
  [PauseError.PermissionDenied, REFUSED],
  [PauseError.WrongRespondent, REFUSED],
  [PauseError.ChannelInterpreterMissing, UNFIT],
  [ValidationError.DtoInvalid, UNFIT],
] as const;

/** A reply nobody could read, with what the pause waits for when the core knows it (names of the code, never a value). */
function unreadOf({ expected }: PauseError.UninterpretableReply): Verdict {
  return expected === undefined
    ? UNREAD
    : { ...UNREAD, text: `${UNREAD.text} Please write ${expected}.` };
}

/** The core's refusal of an answer that no retry can mend; `undefined` for a failure that one may (a store that is down). */
export function refusalOf(error: unknown): Verdict | undefined {
  if (error instanceof PauseError.UninterpretableReply) return unreadOf(error);
  return REFUSALS.find(([kind]) => error instanceof kind)?.[1];
}
