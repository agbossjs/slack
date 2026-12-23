import {
  PauseClosedReason,
  PauseError,
  PauseKind,
  PauseStatus,
  type Page,
  type ResumeOptions,
  type ResumeRequest,
} from "@agboss/core";
import type { ChannelPause, ChannelPauseQuery } from "@agboss/core/channel-transport";
import { FakeTransportApp } from "@agboss/core/testing/contracts";
import type { LogEntry } from "@agboss/core";
import type { SlackPauseApp } from "../../src/index.js";
import type { FakePauses } from "./channel-pauses.setup.js";

export const PAUSE = "0123456789abcdef0123456789abcdef";
export const OTHER_PAUSE = "fedcba9876543210fedcba9876543210";
export const TENANT = "tenant-7";
export const CHANNEL_NAME = "refund-slack";
export const MESSAGE = { channel: "C100", ts: "111.222" };

export interface SeenResume {
  readonly request: ResumeRequest;
  readonly options: ResumeOptions | undefined;
}

const found = (pauseId: string, tenantId: string, externalRef: string): ChannelPause => ({
  pauseId,
  tenantId,
  kind: PauseKind.Approval,
  target: "refund-approval",
  channel: CHANNEL_NAME,
  externalRef,
  status: PauseStatus.Pending,
  askedAt: new Date("2026-01-05T09:00:00.000Z"),
});

/** Whether a lookup lets `pause` through: by its id whatever its status, else open ones only. */
const matches = (
  pause: ChannelPause,
  { pauseId, externalRef, channel }: ChannelPauseQuery,
): boolean =>
  (channel === undefined || pause.channel === channel) &&
  (pauseId === undefined
    ? pause.externalRef === externalRef && pause.status === PauseStatus.Pending
    : pause.pauseId === pauseId);

/** An application with tenanted pauses, answering `enqueueResume` and the lookup as the core does. */
export class FakeApp implements SlackPauseApp, FakePauses {
  readonly seen: SeenResume[] = [];
  readonly queries: ChannelPauseQuery[] = [];
  readonly pauses: ChannelPause[] = [
    found(PAUSE, TENANT, `${MESSAGE.channel}:${MESSAGE.ts}`),
    found(OTHER_PAUSE, "tenant-8", "C100:999.000"),
  ];
  /** Actors the target refuses. */
  readonly refused = new Set<string>(["U_REFUSED"]);
  /** Held until the test releases it, when set: a slow store. */
  gate: Promise<void> | undefined;
  /** Rejections to throw before succeeding. */
  failures: Error[] = [];

  get recorded(): SeenResume[] {
    return this.seen.filter((one) => one.options !== undefined && this.#recorded.has(one));
  }

  readonly #recorded = new Set<SeenResume>();

  /** The application's runtime services (`Clock`, `Logger`, `RateLimitRepository`), as the contract's fake gives them. */
  readonly services: FakeTransportApp;

  constructor(services: FakeTransportApp = new FakeTransportApp()) {
    this.services = services;
  }

  /** The entries the application's `Logger` was written. */
  get logged(): readonly LogEntry[] {
    return this.services.logged;
  }

  resolve<T>(token: abstract new (...args: never[]) => T): T {
    return this.services.resolve(token);
  }

  findPauses(query: ChannelPauseQuery): Promise<Page<ChannelPause>> {
    this.queries.push(query);
    return Promise.resolve({ items: this.pauses.filter((one) => matches(one, query)) });
  }

  async enqueueResume(request: ResumeRequest, options?: ResumeOptions): Promise<unknown> {
    const one: SeenResume = { request, options };
    this.seen.push(one);
    await this.gate;
    const failure = this.failures.shift();
    if (failure !== undefined) throw failure;
    const pause = this.pauses.find((candidate) => candidate.pauseId === request.pauseId);
    if (pause === undefined || pause.tenantId !== options?.tenantId)
      throw new PauseError.UnknownPause({ message: "no such pause" });
    if (pause.status !== PauseStatus.Pending)
      throw new PauseError.Closed({
        pauseId: request.pauseId,
        tenantId: pause.tenantId,
        reason: PauseClosedReason.Answered,
      });
    const actor = (options as { actor?: { id: string } }).actor;
    if (actor === undefined || this.refused.has(actor.id))
      throw new PauseError.PermissionDenied({ message: "the answer is refused" });
    this.pauses[this.pauses.indexOf(pause)] = { ...pause, status: PauseStatus.Resolved };
    this.#recorded.add(one);
    return {};
  }
}
