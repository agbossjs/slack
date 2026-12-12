import type { SlackMessageRef } from "../client/slack-api.js";
import { refOf } from "./message-ref.js";
import { PauseStatus } from "@agboss/core";
import type { SlackPauseApp } from "../support/pause-app.js";

/** Finds the Slack message of a pause by its id: what a notice needs to edit it. */
export type MessageLocator = (pauseId: string) => Promise<SlackMessageRef | undefined>;

const EVERY_STATUS = [
  PauseStatus.Pending,
  PauseStatus.Resolved,
  PauseStatus.Taken,
  PauseStatus.Cancelled,
];

/**
 * A locator that asks the application: the pause's `externalRef` is `<channelId>:<messageTs>`, kept
 * with the pause by every instance, so any pod can edit a message another one posted. `app` is a
 * function because the channel is built before the application exists.
 */
export function locatorOfApp(app: () => SlackPauseApp): MessageLocator {
  return async (pauseId) => {
    const page = await app().listPauses({
      allTenants: true,
      pauseId,
      includePauseIds: true,
      status: EVERY_STATUS,
    });
    const ref = page.items.find((one) => one.pauseId === pauseId)?.externalRef;
    return ref === undefined ? undefined : refOf(ref);
  };
}
