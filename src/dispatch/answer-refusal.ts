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
const UNREAD: Verdict = {
  outcome: DispatchOutcome.NotTaken,
  text: "I could not read that as an answer.",
};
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
  [PauseError.UninterpretableReply, UNREAD],
  [PauseError.ChannelInterpreterMissing, UNFIT],
  [ValidationError.DtoInvalid, UNFIT],
] as const;

/** The core's refusal of an answer that no retry can mend; `undefined` for a failure that one may (a store that is down). */
export const refusalOf = (error: unknown): Verdict | undefined =>
  REFUSALS.find(([kind]) => error instanceof kind)?.[1];
