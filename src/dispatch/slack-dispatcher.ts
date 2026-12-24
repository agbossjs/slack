import { AllowInProcessState, type ResumeRequest, type W3CTraceContext } from "@agboss/core";
import { assertTakesChannelAnswers, type ChannelPause } from "@agboss/core/channel-transport";
import { refText } from "../channel/message-ref.js";
import { errorName } from "../support/logger.js";
import { OnceLedger } from "../support/once-ledger.js";
import type { SlackPauseApp } from "../support/pause-app.js";
import type { SlackServices } from "../support/services.js";
import { GONE, REFUSED, UNCHECKED, unusableOf, type Verdict } from "./answer-refusal.js";
import { requestOf } from "./answer-request.js";
import { DispatchOutcome, isSettled } from "./dispatch-outcome.js";
import type { SlackInboundOptions } from "./dispatcher-options.js";
import { failureOf, isPersonRefused } from "./failed-answer.js";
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
  /** The failures people were told of, by answer, and by card and outage. */
  readonly #failed: OnceLedger<void>;
  /** How many answers were recorded: an outage ends with the next one. */
  #recorded = 0;
  readonly #inFlight = new Set<Promise<unknown>>();

  constructor(app: SlackPauseApp, options: SlackInboundOptions, services: SlackServices) {
    assertTakesChannelAnswers(app, { isTenantNamed: options.allTenants === true });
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
    const work = this.#once(inbound, origin).then((outcome) => this.report(outcome, origin));
    this.#track(work);
    return work;
  }

  /** The outcome of this delivery; a repeat of one handled before, or being handled, is a duplicate unless that failed. */
  async #once(inbound: Verified, origin: InboundOrigin): Promise<DispatchOutcome> {
    // the ledger calls the work at once or not at all: not called, this delivery repeats an earlier one
    const delivery = { isRepeat: true };
    const answer = (): Promise<Verdict> => {
      delivery.isRepeat = false;
      return this.#answer(inbound, origin);
    };
    const { outcome, text } = await this.#seen.run(inbound.key, answer, (one) =>
      isSettled(one.outcome),
    );
    const isFailed = outcome === DispatchOutcome.Failed;
    if (delivery.isRepeat) return isFailed ? outcome : DispatchOutcome.Duplicate;
    if (text !== undefined)
      this.#track(isFailed ? this.#tellFailed(inbound, text) : this.#tell(inbound, text));
    return outcome;
  }

  /** Looks the pause up and records the answer; a failure of either ends in a verdict too. */
  async #answer(inbound: Verified, { traceContext, isLast }: InboundOrigin): Promise<Verdict> {
    let isOfCard = inbound.kind === "action";
    try {
      const found = await this.#find(inbound);
      isOfCard ||= found !== undefined;
      return await this.#handle(inbound, found, traceContext);
    } catch (error) {
      const now = this.#services.clock.now();
      const verdict = failureOf(error, inbound, { now, isLast: isLast === true, isOfCard });
      const facts = { error: errorName(error) };
      if (verdict.outcome === DispatchOutcome.Failed)
        this.#services.logger.warn("slack.dispatch-failed", facts);
      if (verdict.outcome === DispatchOutcome.Unconfirmed)
        this.#services.logger.error("slack.answer-unconfirmed", facts);
      return verdict;
    }
  }

  /** Once for an answer, and once for a card and an outage, however many of the person's answers fail in it. */
  #tellFailed(inbound: Verified, text: string): Promise<void> {
    const outage = `${String(this.#recorded)} ${refText(cardOf(inbound))} ${inbound.actor.id} ${text}`;
    const once = (key: string, tell: () => Promise<void>) =>
      this.#failed.run(key, tell, () => true);
    return once(`${inbound.key} ${text}`, () => once(outage, () => this.#tell(inbound, text)));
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
    const request = requestOf(inbound, found.pauseId, this.#options.buttons);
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
      if (isUnchecked && isPersonRefused(error)) return UNCHECKED;
      throw error;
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
}
