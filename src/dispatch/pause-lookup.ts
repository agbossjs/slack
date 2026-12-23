import { PauseStatus } from "@agboss/core";
import { findChannelPauses, type ChannelPause } from "@agboss/core/channel-transport";
import type { SlackPauseApp } from "../support/pause-app.js";
import type { SlackInboundOptions } from "./dispatcher-options.js";

/**
 * The pause of this id, open or closed (a click on a closed card is told apart from a click on nothing), with its tenant
 * and its card's reference as `send` returned it: `app.listPauses` shows a masked one, which may equal no message.
 */
export async function findByPauseId(
  app: SlackPauseApp,
  options: SlackInboundOptions,
  pauseId: string,
): Promise<ChannelPause | undefined> {
  const tenantId = await options.resolveTenantId?.(pauseId);
  const { items } = await findChannelPauses(app, {
    pauseId,
    ...channelOf(options),
    ...(tenantId === undefined ? {} : { tenantId }),
  });
  return items.find((one) => one.pauseId === pauseId);
}

/** Only the listener's own channel's pauses: two Slack apps may have posted cards with one reference. */
const channelOf = ({ channelName }: SlackInboundOptions): { readonly channel?: string } =>
  channelName === undefined ? {} : { channel: channelName };

/** The open pause whose Slack message is this one (a thread's parent), exactly one. */
export async function findByExternalRef(
  app: SlackPauseApp,
  options: SlackInboundOptions,
  externalRef: string,
): Promise<ChannelPause | undefined> {
  const { items } = await findChannelPauses(app, { externalRef, ...channelOf(options) });
  const [pause, ...others] = items.filter(
    (one) => one.status === PauseStatus.Pending && one.externalRef === externalRef,
  );
  return others.length === 0 ? pause : undefined;
}
