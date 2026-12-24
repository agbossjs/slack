import { PauseClosedReason } from "@agboss/core";
import {
  channelRefusalOf,
  ChannelRefusalReason,
  type ChannelRefusal,
} from "@agboss/core/channel-transport";
import { DispatchOutcome } from "./dispatch-outcome.js";

/** How a payload ended, and what the person is told of it (nothing: the card says it, or it was not for a pause). */
export interface Verdict {
  readonly outcome: DispatchOutcome;
  readonly text?: string;
}

/** A click on a card whose pause this channel does not have, or has no more. */
export const GONE: Verdict = {
  outcome: DispatchOutcome.Unknown,
  text: "This button is not valid any more.",
};
export const REFUSED: Verdict = {
  outcome: DispatchOutcome.Forbidden,
  text: "You may not answer this request.",
};

const OUTCOME: Readonly<Record<ChannelRefusalReason, DispatchOutcome>> = {
  [ChannelRefusalReason.Closed]: DispatchOutcome.Closed,
  [ChannelRefusalReason.UnknownPause]: DispatchOutcome.Unknown,
  [ChannelRefusalReason.WrongPerson]: DispatchOutcome.Forbidden,
  [ChannelRefusalReason.InvalidValue]: DispatchOutcome.NotTaken,
  [ChannelRefusalReason.NotUnderstood]: DispatchOutcome.NotTaken,
  [ChannelRefusalReason.OnHold]: DispatchOutcome.NotTaken,
  [ChannelRefusalReason.LimitReached]: DispatchOutcome.NotTaken,
};

/** What the person is told of each refusal the core gives for good. */
const TEXT: Readonly<Record<ChannelRefusalReason, string>> = {
  [ChannelRefusalReason.Closed]: "This request is closed.",
  [ChannelRefusalReason.UnknownPause]: "This request is closed.",
  [ChannelRefusalReason.WrongPerson]: "You may not answer this request.",
  [ChannelRefusalReason.InvalidValue]: "This request does not take that answer.",
  [ChannelRefusalReason.NotUnderstood]: "I could not read that as an answer.",
  [ChannelRefusalReason.OnHold]: "This request is on hold. Please answer again later.",
  [ChannelRefusalReason.LimitReached]:
    "Your answer was not recorded: this run has reached one of its limits.",
};

/** A repeat, the vendor's or a person's, of an answer that was recorded, or another person's answer that came later: neither is taken. */
const ANSWERED: Verdict = {
  outcome: DispatchOutcome.Duplicate,
  text: "This request was already answered. This click or reply changed nothing.",
};

function textOf({ reason, expected }: ChannelRefusal): string {
  return expected === undefined ? TEXT[reason] : `${TEXT[reason]} Please write ${expected}.`;
}

/** The core's refusal of an answer that no retry can mend; `undefined` for a failure that one may (a store that is down). */
export function refusalOf(error: unknown): Verdict | undefined {
  const refusal = channelRefusalOf(error);
  if (refusal?.closedAs === PauseClosedReason.Answered) return ANSWERED;
  return refusal && { outcome: OUTCOME[refusal.reason], text: textOf(refusal) };
}
