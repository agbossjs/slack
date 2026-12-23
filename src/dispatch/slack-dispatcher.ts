import {
  AllowInProcessState,
  PauseError,
  PauseStatus,
  type ResumeRequest,
  type W3CTraceContext,
} from "@agboss/core";
import { APPROVAL_BUTTONS } from "../blocks/slack-button.js";
import { refText } from "../channel/message-ref.js";
import { errorName } from "../support/logger.js";
import { OnceLedger } from "../support/once-ledger.js";
import type { SlackPauseApp } from "../support/pause-app.js";
import type { SlackServices } from "../support/services.js";
import { DispatchOutcome, isSettled } from "./dispatch-outcome.js";
import type { SlackInboundOptions } from "./dispatcher-options.js";
import { reportInbound, type InboundOrigin } from "./inbound-origin.js";
import { findByExternalRef, findByPauseId, type FoundPause } from "./pause-lookup.js";
import type { SlackInbound } from "./slack-inbound.js";

type Verified = Exclude<SlackInbound, { kind: "ignore" | "invalid" }>;

const DEFAULT_MEMORY = 2048;
/** The channel the inbound metric names when the listener was not told its `channelName`. */
const DEFAULT_CHANNEL = "slack";

/** What the core's refusal of a resume means for the payload that caused it; `undefined`: not a refusal. */
function outcomeOfRefusal(error: unknown): DispatchOutcome | undefined {
  if (error instanceof PauseError.Closed || error instanceof PauseError.NotPaused)
    return DispatchOutcome.Duplicate;
  if (error instanceof PauseError.PermissionDenied || error instanceof PauseError.WrongRespondent)
    return DispatchOutcome.Forbidden;
  if (error instanceof PauseError.UnknownPause) return DispatchOutcome.Unknown;
  if (error instanceof PauseError.UninterpretableReply) return DispatchOutcome.Ignored;
  return undefined;
}

/**
 * Turns verified Slack payloads into `app.resume`, the one place both the webhook listener and Socket
 * Mode answer pauses through. A click is bound to the pause it answers: its button is one the card
 * offered, the pause is open, asked through this Slack channel, and its `externalRef` is exactly the
 * message the click came from. A payload seen before (Slack's retry, a redelivered envelope) is
 * answered from memory; two listeners racing for one pause are settled by the core (`Closed`). Every
 * delivery is told to the inbound metric once, when it has settled (#1612).
 */
@AllowInProcessState({ reason: "Bounded per-pod retry-deduplication cache of handled payloads" })
export class SlackDispatcher {
  readonly #app: SlackPauseApp;
  readonly #options: SlackInboundOptions;
  readonly #services: SlackServices;
  readonly #seen: OnceLedger<DispatchOutcome>;
  readonly #inFlight = new Set<Promise<unknown>>();

  constructor(app: SlackPauseApp, options: SlackInboundOptions, services: SlackServices) {
    this.#app = app;
    this.#options = options;
    this.#services = services;
    this.#seen = new OnceLedger(options.memory ?? DEFAULT_MEMORY);
  }

  /** Handles one payload and reports it; never rejects. */
  dispatch(inbound: SlackInbound, origin: InboundOrigin): Promise<DispatchOutcome> {
    if (inbound.kind === "invalid")
      return Promise.resolve(this.report(DispatchOutcome.Forbidden, origin));
    if (inbound.kind === "ignore")
      return Promise.resolve(this.report(DispatchOutcome.Ignored, origin));
    // the ledger calls the work at once or not at all: not called, this delivery repeats an earlier one
    let isRepeat = true;
    const handle = (): Promise<DispatchOutcome> => {
      isRepeat = false;
      return this.#handle(inbound, origin.traceContext);
    };
    const work = this.#seen
      .run(inbound.key, handle, isSettled)
      .catch((error: unknown) => {
        this.#services.logger.warn("slack.dispatch-failed", {
          error: errorName(error),
        });
        return DispatchOutcome.Failed;
      })
      .then((outcome) => {
        this.report(isRepeat ? DispatchOutcome.Duplicate : outcome, origin);
        return outcome;
      });
    this.#inFlight.add(work);
    void work.finally(() => this.#inFlight.delete(work));
    return work;
  }

  /** Tells the inbound metric of a delivery that ended as `outcome`, here or before it was dispatched; gives it back. */
  report(outcome: DispatchOutcome, origin: InboundOrigin): DispatchOutcome {
    const channel = this.#options.channelName ?? DEFAULT_CHANNEL;
    reportInbound(this.#app, this.#services.clock, channel, origin, outcome);
    return outcome;
  }

  /** Resolves when every payload dispatched so far has settled: wait for it before `app.close()`. */
  async settled(): Promise<void> {
    while (this.#inFlight.size > 0) await Promise.allSettled([...this.#inFlight]);
  }

  async #handle(
    inbound: Verified,
    traceContext: W3CTraceContext | undefined,
  ): Promise<DispatchOutcome> {
    if (!this.#teamAllowed(inbound)) return DispatchOutcome.Forbidden;
    const found = await this.#find(inbound);
    if (found === undefined)
      return inbound.kind === "action" ? DispatchOutcome.Unknown : DispatchOutcome.Ignored;
    if (!this.#isBound(found, inbound)) return DispatchOutcome.Forbidden;
    if (found.pause.status !== PauseStatus.Pending) return DispatchOutcome.Duplicate;
    const request = this.#requestOf(inbound, found.pauseId);
    if (request === undefined) return DispatchOutcome.Ignored;
    try {
      await this.#app.resume(request, {
        tenantId: found.tenantId,
        actor: inbound.actor,
        ...(traceContext === undefined ? {} : { traceContext }),
      });
      return DispatchOutcome.Resumed;
    } catch (error) {
      const refused = outcomeOfRefusal(error);
      if (refused === undefined) throw error;
      return refused;
    }
  }

  /** The user's own team must be allowed, and agree with the envelope's when it names one (shared channels). */
  #teamAllowed(inbound: Verified): boolean {
    const allowed = this.#options.allowedTeamIds;
    if (allowed === undefined) return true;
    const { envelopeTeamId } = inbound;
    if (envelopeTeamId !== undefined && envelopeTeamId !== inbound.actor.orgId) return false;
    return allowed.includes(inbound.actor.orgId);
  }

  #find(inbound: Verified): Promise<FoundPause | undefined> {
    return inbound.kind === "action"
      ? findByPauseId(this.#app, this.#options, inbound.pauseId)
      : findByExternalRef(this.#app, refText(inbound.thread));
  }

  /** The click came from the very message the pause was sent as, through this Slack channel. */
  #isBound(found: FoundPause, inbound: Verified): boolean {
    const channelName = this.#options.channelName;
    if (channelName !== undefined && found.pause.channel !== channelName) return false;
    const message = inbound.kind === "action" ? inbound.message : inbound.thread;
    return found.pause.externalRef === refText(message);
  }

  #requestOf(inbound: Verified, pauseId: string): ResumeRequest | undefined {
    if (inbound.kind === "reply") return { pauseId, reply: inbound.text };
    const buttons = this.#options.buttons ?? APPROVAL_BUTTONS;
    const button = buttons.find((one) => one.actionId === inbound.actionId);
    return button === undefined ? undefined : { pauseId, decision: button.decision };
  }
}
