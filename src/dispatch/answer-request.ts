import type { ResumeRequest } from "@agboss/core";
import { APPROVAL_BUTTONS, type SlackButton } from "../blocks/slack-button.js";
import type { Verified } from "./person-teller.js";

/** What the core is asked to record: the reply's words, or the decision of the button the card offered; `undefined` for neither. */
export function requestOf(
  inbound: Verified,
  pauseId: string,
  buttons: readonly SlackButton[] = APPROVAL_BUTTONS,
): ResumeRequest | undefined {
  if (inbound.kind === "reply")
    return "text" in inbound.said ? { pauseId, reply: inbound.said.text } : undefined;
  const button = buttons.find((one) => one.actionId === inbound.actionId);
  return button === undefined ? undefined : { pauseId, decision: button.decision };
}
