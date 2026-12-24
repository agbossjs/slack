import { PauseClosedReason } from "@agboss/core";
import { ChannelRefusalReason, type ChannelRefusal } from "@agboss/core/channel-transport";
import { DispatchOutcome } from "./dispatch-outcome.js";
import type { Verified } from "./person-teller.js";
import type { UnusableReply } from "./typed-text.js";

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
/** Refused, but Slack did not say whether the person is of the group the request is for. */
export const UNCHECKED: Verdict = {
  outcome: DispatchOutcome.Forbidden,
  text: "I could not check whether you may answer this request, so nothing was recorded. Please try again.",
};

/** A reply that cannot be taken as it is written, and how to write it. */
const NOT_USABLE: Readonly<Record<UnusableReply, Verdict>> = {
  "more-below": {
    outcome: DispatchOutcome.NotTaken,
    text: "Nothing was recorded, because your message has more than the answer. Please send the answer alone, with no quote and no code block below it.",
  },
  "only-code": {
    outcome: DispatchOutcome.NotTaken,
    text: "Nothing was recorded, because I do not read code blocks. Please send your answer as plain text, in the form the card shows, for example: amount: 12",
  },
};

/** What a reply that cannot be taken as it is written is told; `undefined` for any other, and for a click. */
export const unusableOf = (inbound: Verified): Verdict | undefined =>
  inbound.kind === "reply" && "unusable" in inbound.said
    ? NOT_USABLE[inbound.said.unusable]
    : undefined;

const OUTCOME: Readonly<Record<ChannelRefusalReason, DispatchOutcome>> = {
  [ChannelRefusalReason.Closed]: DispatchOutcome.Closed,
  [ChannelRefusalReason.UnknownPause]: DispatchOutcome.Unknown,
  [ChannelRefusalReason.WrongPerson]: DispatchOutcome.Forbidden,
  [ChannelRefusalReason.InvalidValue]: DispatchOutcome.NotTaken,
  [ChannelRefusalReason.NotUnderstood]: DispatchOutcome.NotTaken,
  [ChannelRefusalReason.OnHold]: DispatchOutcome.NotTaken,
  [ChannelRefusalReason.LimitReached]: DispatchOutcome.NotTaken,
  [ChannelRefusalReason.NotPossibleNow]: DispatchOutcome.Unconfirmed,
};

/** What the person is told of each refusal of the core. */
const TEXT: Readonly<Record<ChannelRefusalReason, string>> = {
  [ChannelRefusalReason.Closed]: "This request is closed.",
  [ChannelRefusalReason.UnknownPause]: "This request is closed.",
  [ChannelRefusalReason.WrongPerson]: "You may not answer this request.",
  [ChannelRefusalReason.InvalidValue]: "This request does not take that answer.",
  [ChannelRefusalReason.NotUnderstood]: "I could not read that as an answer.",
  [ChannelRefusalReason.OnHold]: "This request is on hold. Please answer again later.",
  [ChannelRefusalReason.LimitReached]:
    "Your answer was not recorded: this run has reached one of its limits.",
  // it may be recorded all the same, so this never says that it was not
  [ChannelRefusalReason.NotPossibleNow]:
    "We could not confirm your answer. Look at the card before you answer again.",
};

/**
 * A repeat of an answer that was recorded, or another person's answer that came later. It may be the very answer that counts, whose
 * first delivery failed after it was recorded, and a stranger may read it: it says neither that this one changed nothing nor who answered.
 */
const ANSWERED: Verdict = {
  outcome: DispatchOutcome.Duplicate,
  text: "This request was already answered.",
};

function textOf({ reason, expected }: ChannelRefusal): string {
  return expected === undefined ? TEXT[reason] : `${TEXT[reason]} Please write ${expected}.`;
}

/** What the core's refusal means for the payload and the person; one that `mayPass` is no end yet (`failureOf`). */
export function verdictOf(refusal: ChannelRefusal): Verdict {
  if (refusal.closedAs === PauseClosedReason.Answered) return ANSWERED;
  return { outcome: OUTCOME[refusal.reason], text: textOf(refusal) };
}
