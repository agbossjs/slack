import { PauseClosedReason } from "@agboss/core";
import {
  channelRefusalOf,
  ChannelRefusalReason,
  type ChannelRefusal,
} from "@agboss/core/channel-transport";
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
  [ChannelRefusalReason.NotPossibleNow]: DispatchOutcome.Failed,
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
  [ChannelRefusalReason.NotPossibleNow]:
    "Your answer cannot be taken right now and was not recorded. Please try again in a few minutes.",
};

/** What a person is told of an answer that could not be recorded: Slack sends a reply again, never a click. */
const FAILED_TEXT = {
  action: "Your answer was not recorded. Please press the button again.",
  reply: "Your answer is not recorded yet. If the card does not change soon, please send it again.",
} as const;

/** A repeat, the vendor's or a person's, of an answer that was recorded, or another person's answer that came later: neither is taken. */
const ANSWERED: Verdict = {
  outcome: DispatchOutcome.Duplicate,
  text: "This request was already answered. This click or reply changed nothing.",
};

function textOf({ reason, expected }: ChannelRefusal): string {
  return expected === undefined ? TEXT[reason] : `${TEXT[reason]} Please write ${expected}.`;
}

/**
 * The core's refusal of an answer that no retry can mend; `undefined` for a failure that one may: a store that is down, or an
 * answer another instance may take (`mayPass`).
 */
export function refusalOf(error: unknown): Verdict | undefined {
  const refusal = channelRefusalOf(error);
  if (refusal === undefined || refusal.mayPass === true) return undefined;
  if (refusal.closedAs === PauseClosedReason.Answered) return ANSWERED;
  return { outcome: OUTCOME[refusal.reason], text: textOf(refusal) };
}

/** What the person is told of an answer that failed and is not recorded: the core's reason when it gave one. */
export function failureText(error: unknown, kind: Verified["kind"]): string {
  const refusal = channelRefusalOf(error);
  return refusal === undefined ? FAILED_TEXT[kind] : textOf(refusal);
}
