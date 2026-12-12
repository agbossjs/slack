import type { SlackMessageRef } from "../client/slack-api.js";

/** The pause's `externalRef`: `<channelId>:<messageTs>`. */
export const refText = (ref: SlackMessageRef): string => `${ref.channel}:${ref.ts}`;

/** The message an `externalRef` names; `undefined` for text that is not one. */
export function refOf(text: string): SlackMessageRef | undefined {
  const at = text.indexOf(":");
  if (at <= 0 || at === text.length - 1) return undefined;
  return { channel: text.slice(0, at), ts: text.slice(at + 1) };
}
