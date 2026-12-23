import {
  PauseClosedReason,
  PauseError,
  PauseKind,
  PauseRespondent,
  PauseStatus,
  type ListedPause,
  type Page,
  type PausesQuery,
  type ResumeOptions,
  type ResumeRequest,
} from "@agboss/core";
import { FakeTransportApp } from "@agboss/core/testing/contracts";
import type { LogEntry } from "@agboss/core";
import type { SlackPauseApp } from "../../src/index.js";

export const PAUSE = "0123456789abcdef0123456789abcdef";
export const OTHER_PAUSE = "fedcba9876543210fedcba9876543210";
export const TENANT = "tenant-7";
export const CHANNEL_NAME = "refund-slack";
export const MESSAGE = { channel: "C100", ts: "111.222" };

export interface SeenResume {
  readonly request: ResumeRequest;
  readonly options: ResumeOptions | undefined;
}

const listed = (pauseId: string, tenantId: string, externalRef: string): ListedPause => ({
  pauseId,
  pauseKey: `${tenantId}:${pauseId.slice(0, 6)}`,
  tenantId,
  kind: PauseKind.Approval,
  respondent: PauseRespondent.Delegate,
  step: "clerk",
  target: "refund-approval",
  channel: CHANNEL_NAME,
  externalRef,
  input: { amount: 10 },
  trail: [],
  childExecutionId: undefined,
  itemIndex: undefined,
  status: PauseStatus.Pending,
  rootExecutionId: "root-1",
  threadId: "thread-1",
  askedAt: new Date("2026-01-05T09:00:00.000Z"),
});

/** Whether a listing's filters let `pause` through (open ones only unless a status is asked). */
function matches(pause: ListedPause, query: PausesQuery | undefined): boolean {
  if (query?.pauseId !== undefined && pause.pauseId !== query.pauseId) return false;
  if (query?.externalRef !== undefined && pause.externalRef !== query.externalRef) return false;
  const statuses = [query?.status ?? PauseStatus.Pending].flat();
  return statuses.includes(pause.status);
}

/** An application with tenanted pauses, answering `enqueueResume` and `listPauses` as the core does. */
export class FakeApp implements SlackPauseApp {
  readonly seen: SeenResume[] = [];
  readonly queries: (PausesQuery | undefined)[] = [];
  readonly pauses: ListedPause[] = [
    listed(PAUSE, TENANT, `${MESSAGE.channel}:${MESSAGE.ts}`),
    listed(OTHER_PAUSE, "tenant-8", "C100:999.000"),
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

  listPauses(query?: PausesQuery): Promise<Page<ListedPause>> {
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
    const actor = (options as { actor?: { id: string } }).actor;
    if (actor === undefined || this.refused.has(actor.id))
      throw new PauseError.PermissionDenied({ message: "the answer is refused" });
    if (pause.status !== PauseStatus.Pending)
      throw new PauseError.Closed({
        pauseId: request.pauseId,
        tenantId: pause.tenantId,
        reason: PauseClosedReason.Answered,
      });
    this.pauses[this.pauses.indexOf(pause)] = { ...pause, status: PauseStatus.Resolved };
    this.#recorded.add(one);
    return {};
  }
}
