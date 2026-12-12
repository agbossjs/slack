import type { ListedPause } from "@agboss/core";
import { PauseStatus } from "@agboss/core";
import type { PauseScope, SlackPauseApp } from "../support/pause-app.js";
import type { SlackInboundOptions } from "./dispatcher-options.js";

/** An open pause found for a payload, with the tenant to answer it in. */
export interface FoundPause {
  readonly pauseId: string;
  readonly tenantId: string;
  readonly pause: ListedPause;
}

async function scopeOf(
  options: SlackInboundOptions,
  pauseId: string | undefined,
): Promise<PauseScope> {
  const tenantId = pauseId === undefined ? undefined : await options.resolveTenantId?.(pauseId);
  return tenantId === undefined ? { allTenants: true } : { tenantId };
}

const isOpen = (pause: ListedPause): boolean => pause.status === PauseStatus.Pending;

/** Every state a pause is kept in: a click on a closed card is told apart from a click on nothing. */
const ANY_STATUS = [
  PauseStatus.Pending,
  PauseStatus.Resolved,
  PauseStatus.Taken,
  PauseStatus.Cancelled,
];

/** The pause of this id, open or closed: one indexed lookup, which also tells its tenant. */
export async function findByPauseId(
  app: SlackPauseApp,
  options: SlackInboundOptions,
  pauseId: string,
): Promise<FoundPause | undefined> {
  const scope = await scopeOf(options, pauseId);
  const page = await app.listPauses({
    ...scope,
    pauseId,
    includePauseIds: true,
    status: ANY_STATUS,
  });
  const pause = page.items.find((one) => one.pauseId === pauseId);
  return pause === undefined ? undefined : { pauseId, tenantId: pause.tenantId, pause };
}

/** The open pause whose Slack message is this one (a thread's parent), exactly one. */
export async function findByExternalRef(
  app: SlackPauseApp,
  externalRef: string,
): Promise<FoundPause | undefined> {
  const page = await app.listPauses({ allTenants: true, externalRef, includePauseIds: true });
  const open = page.items.filter((one) => isOpen(one) && one.externalRef === externalRef);
  const [pause, ...others] = open;
  if (pause?.pauseId === undefined || others.length > 0) return undefined;
  return { pauseId: pause.pauseId, tenantId: pause.tenantId, pause };
}
