import {
  channelRefusalOf,
  ChannelRefusalReason,
  type ChannelRefusal,
} from "@agboss/core/channel-transport";
import { verdictOf, type Verdict } from "./answer-refusal.js";
import { DispatchOutcome } from "./dispatch-outcome.js";
import type { Verified } from "./person-teller.js";

/** Slack sends a reply again a few times: it may still count, and it may have been recorded before the failure. */
const MAY_STILL_COUNT =
  "We could not check your answer yet. We keep trying for a few minutes and it may still count; you need not answer again.";
/** Slack never sends a click again, so nobody keeps trying: the card says whether it was recorded. */
const CLICK_NOT_CHECKED =
  "We could not check your answer, and Slack does not send a click again. Look at the card before you answer again.";
const CLICK_NOT_KNOWN =
  "We do not know whether your answer was saved. Look at the card before you answer again.";

/** A refusal for good is the same at any time. */
const ANY_TIME = new Date(0);

/** The last delivery failed: nobody could confirm the answer, and nobody will try again. */
const LET_GO: ChannelRefusal = { reason: ChannelRefusalReason.NotPossibleNow };

/** The core refused the person, at any time and for good. */
export function isPersonRefused(error: unknown): boolean {
  const refusal = channelRefusalOf(error, { answeredAt: ANY_TIME, now: ANY_TIME });
  return refusal?.reason === ChannelRefusalReason.WrongPerson;
}

/** When the answer failed, and what is known of its delivery. */
export interface FailedDelivery {
  readonly now: Date;
  /** Slack does not deliver it again. */
  readonly isLast: boolean;
  /** The message is known to hold a card of this listener: other people's talk is told nothing. */
  readonly isOfCard: boolean;
}

/**
 * How an answer ends that the lookup or the core did not take: refused, let go because it failed for `ANSWER_RETRY_FOR` or for the
 * last time, or `Failed`, which a redelivery may mend. Its text goes to the person, once for each state.
 */
export function failureOf(error: unknown, inbound: Verified, delivery: FailedDelivery): Verdict {
  const { now, isLast } = delivery;
  const { answeredAt } = inbound;
  // a refusal at any age: the pause was found, so its message is a card
  const isOfPause = channelRefusalOf(error, { answeredAt: now, now }) !== undefined;
  const isTold = delivery.isOfCard || isOfPause;
  const refusal = channelRefusalOf(error, { answeredAt, now });
  const isOver = refusal !== undefined && refusal.mayPass !== true;
  if (isOver || isLast) {
    const verdict = verdictOf(isOver ? refusal : LET_GO);
    return isTold ? verdict : { outcome: verdict.outcome };
  }
  if (!isTold) return { outcome: DispatchOutcome.Failed };
  const clickText = refusal === undefined ? CLICK_NOT_KNOWN : CLICK_NOT_CHECKED;
  const text = inbound.kind === "reply" ? MAY_STILL_COUNT : clickText;
  return { outcome: DispatchOutcome.Failed, text };
}
