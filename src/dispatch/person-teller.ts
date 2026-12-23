import { clipMrkdwn } from "../blocks/mrkdwn.js";
import type { SlackApiClient, SlackMessageRef } from "../client/slack-api.js";
import { errorName, type SlackLogger } from "../support/logger.js";
import type { SlackInbound } from "./slack-inbound.js";

/** Slack recommends at most 4000 characters of text in a message. */
const MAX_TEXT = 4000;

/** A payload that names a person and the message they answered on. */
export type Verified = Exclude<SlackInbound, { kind: "ignore" | "invalid" }>;

/** The card's message: a click came from it, a reply is in its thread. */
export const cardOf = (inbound: Verified): SlackMessageRef =>
  inbound.kind === "action" ? inbound.message : inbound.thread;

/**
 * Tells one person what became of their click or reply, in a message only they see (`chat.postEphemeral`): under the
 * card for a click, in the thread for a reply. A failure to tell is logged by its class and fails nothing.
 */
export async function tellPerson(
  api: SlackApiClient,
  logger: SlackLogger,
  inbound: Verified,
  text: string,
): Promise<void> {
  const { channel, ts } = cardOf(inbound);
  try {
    await api.postEphemeral({
      channel,
      user: inbound.actor.id,
      text: clipMrkdwn(text, MAX_TEXT),
      ...(inbound.kind === "reply" ? { threadTs: ts } : {}),
    });
  } catch (error) {
    logger.warn("slack.tell-failed", { error: errorName(error) });
  }
}
