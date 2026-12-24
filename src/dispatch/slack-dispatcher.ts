import { AllowInProcessState, type ResumeRequest, type W3CTraceContext } from "@agboss/core";
import { assertTakesChannelAnswers, type ChannelPause } from "@agboss/core/channel-transport";
import { APPROVAL_BUTTONS } from "../blocks/slack-button.js";
import { refText } from "../channel/message-ref.js";
import { errorName } from "../support/logger.js";
import { OnceLedger } from "../support/once-ledger.js";
import type { SlackPauseApp } from "../support/pause-app.js";
import type { SlackServices } from "../support/services.js";
import {
  failureText,
  GONE,
  REFUSED,
  refusalOf,
  UNCHECKED,
  unusableOf,
  type Verdict,
} from "./answer-refusal.js";
import { DispatchOutcome, isSettled } from "./dispatch-outcome.js";
import type { SlackInboundOptions } from "./dispatcher-options.js";
import { reportInbound, type InboundOrigin } from "./inbound-origin.js";
import { membershipOf } from "./membership.js";
import { findByExternalRef, findByPauseId } from "./pause-lookup.js";
import { cardOf, tellPerson, type Verified } from "./person-teller.js";
import type { SlackInbound } from "./slack-inbound.js";

const DEFAULT_MEMORY = 2048;

const IGNORED: Verdict = { outcome: DispatchOutcome.Ignored };
/** A payload of another listener's card, or a forged one: only a click is told, a thread may be another's. */
const unboundOf = (inbound: Verified): Verdict => ({
  outcome: DispatchOutcome.Forbidden,
  ...(inbound.kind === "action" ? { text: "This button is not valid." } : {}),
});

/**
 * Turns verified Slack payloads into `app.enqueueResume`, the one place both the webhook listener and Socket
 * Mode answer pauses through. A click is bound to the pause it answers: its button is one the card
 * offered, the pause was asked through this Slack channel, and its `externalRef` is exactly the
 * message the click came from. A payload seen before (Slack's retry, a redelivered envelope) is
 * answered from memory; two listeners racing for one pause are settled by the core (`Closed`). Every
 * delivery is told to the inbound metric once, when it has settled (#1612); a person whose answer is not taken is told why.
 */
@AllowInProcessState({ reason: "Bounded per-pod retry-deduplication cache of handled payloads" })
export class SlackDispatcher {
  readonly #app: SlackPauseApp;
  readonly #options: SlackInboundOptions;
  readonly #services: SlackServices;
  readonly #seen: OnceLedger<Verdict>;
  /** Who was told of a failure, for which card and in which outage: once, however many of their answers fail. */
  readonly #failed: OnceLedger<void>;
  /** How many answers were recorded: an outage ends with the next one. */
  #recorded = 0;
  readonly #inFlight = new Set<Promise<unknown>>();

  constructor(app: SlackPauseApp, options: SlackInboundOptions, services: SlackServices) {
    assertTakesChannelAnswers(app);
    this.#app = app;
    this.#options = options;
    this.#services = services;
    this.#seen = new OnceLedger(options.memory ?? DEFAULT_MEMORY);
    this.#failed = new OnceLedger(options.memory ?? DEFAULT_MEMORY);
  }

  /** Handles one payload and reports it; never rejects. */
  dispatch(inbound: SlackInbound, origin: InboundOrigin): Promise<DispatchOutcome> {
    if (inbound.kind === "invalid")
      return Promise.resolve(this.report(DispatchOutcome.Forbidden, origin));
    if (inbound.kind === "ignore")
      return Promise.resolve(this.report(DispatchOutcome.Ignored, origin));
    const work = this.#once(inbound, origin.traceContext).then((outcome) =>
      this.report(outcome, origin),
    );
    this.#track(work);
    return work;
  }

  /** The outcome of this delivery; a repeat of one handled before, or being handled, is a duplicate unless that failed. */
  async #once(inbound: Verified, trace: W3CTraceContext | undefined): Promise<DispatchOutcome> {
    // the ledger calls the work at once or not at all: not called, this delivery repeats an earlier one
    const delivery = { isRepeat: true, isOfCard: inbound.kind === "action" };
    const handle = async (): Promise<Verdict> => {
      delivery.isRepeat = false;
      const found = await this.#find(inbound);
      delivery.isOfCard ||= found !== undefined;
      return this.#handle(inbound, found, trace);
    };
    try {
      const { outcome, text } = await this.#seen.run(inbound.key, handle, (one) =>
        isSettled(one.outcome),
      );
      if (delivery.isRepeat) return DispatchOutcome.Duplicate;
      if (text !== undefined) this.#track(this.#tell(inbound, text));
      return outcome;
    } catch (error) {
      this.#services.logger.warn("slack.dispatch-failed", { error: errorName(error) });
      const tell = (): Promise<void> => this.#tell(inbound, failureText(error, inbound.kind));
      // a reply whose thread is not known to hold a card may be any talk of the workspace
      const told = `${String(this.#recorded)} ${refText(cardOf(inbound))} ${inbound.actor.id}`;
      if (delivery.isOfCard) this.#track(this.#failed.run(told, tell, () => true));
      return DispatchOutcome.Failed;
    }
  }

  #tell(inbound: Verified, text: string): Promise<void> {
    return tellPerson(this.#options.api, this.#services.logger, inbound, text);
  }

  #track(work: Promise<unknown>): void {
    this.#inFlight.add(work);
    void work.finally(() => this.#inFlight.delete(work));
  }

  /** Tells the inbound metric of a delivery that ended as `outcome`, here or before it was dispatched; gives it back. */
  report(outcome: DispatchOutcome, origin: InboundOrigin): DispatchOutcome {
    reportInbound(this.#app, this.#services.clock, this.#options.channelName, origin, outcome);
    return outcome;
  }

  /** Resolves when every payload dispatched so far has settled and its person was told: wait for it before `app.close()`. */
  async settled(): Promise<void> {
    while (this.#inFlight.size > 0) await Promise.allSettled([...this.#inFlight]);
  }

  /** Why the payload cannot answer the pause it was `found` to be for. */
  #refusalBefore(inbound: Verified, found: ChannelPause | undefined): Verdict | undefined {
    const isBound = found !== undefined && this.#isBound(found, inbound);
    // a thread that holds no card of this listener is other people's talk: nobody there is told anything
    if (inbound.kind === "reply" && !isBound)
      return found === undefined ? IGNORED : unboundOf(inbound);
    if (!this.#teamAllowed(inbound)) return REFUSED;
    if (found === undefined) return GONE;
    return isBound ? unusableOf(inbound) : unboundOf(inbound);
  }

  async #handle(
    inbound: Verified,
    found: ChannelPause | undefined,
    traceContext: W3CTraceContext | undefined,
  ): Promise<Verdict> {
    const refused = this.#refusalBefore(inbound, found);
    if (refused !== undefined || found === undefined) return refused ?? GONE;
    const request = this.#requestOf(inbound, found.pauseId);
    return request === undefined ? IGNORED : this.#record(request, inbound, found, traceContext);
  }

  /** Records the answer as the person Slack verified, a member of the groups it lists them in. */
  async #record(
    request: ResumeRequest,
    inbound: Verified,
    found: ChannelPause,
    traceContext: W3CTraceContext | undefined,
  ): Promise<Verdict> {
    const { api } = this.#options;
    const groups = found.assigneeGroups ?? [];
    const { actor, isUnchecked } = await membershipOf(api, this.#services, inbound.actor, groups);
    try {
      await this.#app.enqueueResume(request, {
        tenantId: found.tenantId,
        actor,
        ...(traceContext === undefined ? {} : { traceContext }),
      });
      this.#recorded += 1;
      return { outcome: DispatchOutcome.Resumed };
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal === undefined) throw error;
      return isUnchecked && refusal.outcome === DispatchOutcome.Forbidden ? UNCHECKED : refusal;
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

  #find(inbound: Verified): Promise<ChannelPause | undefined> {
    return inbound.kind === "action"
      ? findByPauseId(this.#app, this.#options, inbound.pauseId)
      : findByExternalRef(this.#app, this.#options, refText(inbound.thread));
  }

  /** The click came from the very message the pause was sent as, through this Slack channel. */
  #isBound(found: ChannelPause, inbound: Verified): boolean {
    return (
      found.channel === this.#options.channelName && found.externalRef === refText(cardOf(inbound))
    );
  }

  #requestOf(inbound: Verified, pauseId: string): ResumeRequest | undefined {
    if (inbound.kind === "reply")
      return "text" in inbound.said ? { pauseId, reply: inbound.said.text } : undefined;
    const buttons = this.#options.buttons ?? APPROVAL_BUTTONS;
    const button = buttons.find((one) => one.actionId === inbound.actionId);
    return button === undefined ? undefined : { pauseId, decision: button.decision };
  }
}
