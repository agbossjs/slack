import { PauseClosedReason } from "@agboss/core";
import { momentOf } from "../blocks/mrkdwn.js";

const CLOSED: Readonly<Record<PauseClosedReason, string>> = {
  [PauseClosedReason.Answered]: "Answered",
  [PauseClosedReason.Expired]: "Expired without an answer",
  [PauseClosedReason.Cancelled]: "Cancelled",
  [PauseClosedReason.Withdrawn]: "Withdrawn",
  [PauseClosedReason.TreeEnded]: "Closed: the workflow ended",
  [PauseClosedReason.Reassigned]: "Reassigned: a newer card replaces this one",
};

const SLACK_USER = /^[UW][A-Z0-9]{2,}$/;

/** The final status line of a closed pause; who answered is a mention when the actor is a Slack user. */
export function closedStatus(
  reason: PauseClosedReason,
  actor: { readonly id: string } | undefined,
): string {
  const by = actor !== undefined && SLACK_USER.test(actor.id) ? ` by <@${actor.id}>` : "";
  return `${CLOSED[reason]}${reason === PauseClosedReason.Answered ? by : ""}`;
}

/** The status line of a pause whose deadline changed. */
export const deadlineStatus = (expiresAt: Date | undefined): string =>
  expiresAt === undefined ? "No deadline now" : `Due ${momentOf(expiresAt)}`;

/** The status line of a pause that is about to expire. */
export const expiringStatus = (expiresAt: Date): string => `Expiring ${momentOf(expiresAt)}`;
