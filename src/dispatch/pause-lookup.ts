import { PauseStatus } from "@agboss/core";
import { findChannelPauses, type ChannelPause } from "@agboss/core/channel-transport";
import type { SlackPauseApp } from "../support/pause-app.js";
import type { SlackInboundOptions } from "./dispatcher-options.js";

/** `resolveTenantId` failed for the pause of a reply: its thread has a card of this listener, so its writer is told. */
export class TenantNotResolvedError extends Error {
  constructor(cause: unknown) {
    super("resolveTenantId failed", { cause });
    this.name = "TenantNotResolvedError";
  }
}

/** Whose pauses are looked up: the tenant's, every tenant's when the listener serves them all, else the application's one. */
const scopeOf = ({ allTenants }: SlackInboundOptions, tenantId?: string) =>
  tenantId === undefined ? (allTenants === true ? { allTenants } : {}) : { tenantId };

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
    channel: options.channelName,
    ...scopeOf(options, tenantId),
  });
  return items.find((one) => one.pauseId === pauseId);
}

/**
 * The open pause whose Slack message is this one (a thread's parent), exactly one; only among the listener's own
 * channel's pauses, for two Slack apps may have posted cards with one reference.
 */
export async function findByExternalRef(
  app: SlackPauseApp,
  options: SlackInboundOptions,
  externalRef: string,
): Promise<ChannelPause | undefined> {
  const { items } = await findChannelPauses(app, {
    externalRef,
    channel: options.channelName,
    ...scopeOf(options),
  });
  const [pause, ...others] = items.filter(
    (one) => one.status === PauseStatus.Pending && one.externalRef === externalRef,
  );
  if (pause === undefined || others.length > 0) return undefined;
  let tenantId: string | undefined;
  try {
    tenantId = await options.resolveTenantId?.(pause.pauseId);
  } catch (cause) {
    throw new TenantNotResolvedError(cause);
  }
  return tenantId === undefined || tenantId === pause.tenantId ? pause : undefined;
}
