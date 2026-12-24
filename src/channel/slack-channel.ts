import {
  AllowInProcessState,
  ChannelOutcome,
  type ChannelAsk,
  type ChannelOutcome as Outcome,
  type ChannelPauseAnswerNotTakenEvent,
  type ChannelPauseClosedEvent,
  type ChannelPauseExpiringEvent,
  type ChannelPauseJoinFailedEvent,
  type ChannelPauseReassignedEvent,
  type ChannelPauseTimeoutChangedEvent,
} from "@agboss/core";
import { howToAnswer, missingInputOf } from "../blocks/missing-input.js";
import { pauseCard, type Card, type CardContext } from "../blocks/pause-card.js";
import { APPROVAL_BUTTONS, type SlackButton } from "../blocks/slack-button.js";
import type { SlackApiClient, SlackMessageRef } from "../client/slack-api.js";
import { SILENT_LOGGER, type SlackLogger } from "../support/logger.js";
import { OnceLedger } from "../support/once-ledger.js";
import { refOf, refText } from "./message-ref.js";
import { closedStatus, deadlineStatus, expiringStatus } from "./notice-status.js";

export interface SlackChannelOptions {
  readonly api: SlackApiClient;
  /** The Slack channel (or user) id cards are posted to. */
  readonly channel: string | ((ask: { readonly assignees?: readonly string[] }) => string);
  /**
   * Default Approve / Reject (`ApprovalDecision`); an `@ExternalTask` lists its own answers. The ask of
   * `HoldMissingInputTask` has none by default: it is answered with the value, in the card's thread.
   */
  readonly buttons?: readonly SlackButton[];
  /** The card's title from what the pause asks; default names the tool, or says a task is waiting. */
  readonly title?: (context: CardContext) => string;
  /** Where the channel says what it set aside (a notice with no card to edit); default: nowhere. */
  readonly logger?: SlackLogger;
  /** How many deliveries and messages are remembered in this process; default 2048. */
  readonly memory?: number;
}

const DEFAULT_MEMORY = 2048;

/** What a notice names of a pause. */
interface Notice {
  readonly pauseId: string;
  /** What `send` returned for the pause (`<channelId>:<messageTs>`): absent when it returned none. */
  readonly externalRef?: string;
  readonly deliveryId: string;
  readonly input: unknown;
  readonly toolCall?: CardContext["toolCall"];
}

/** How a refreshed card ends: its status line, whether it can still be answered, who it is for. */
interface CardShape {
  readonly open: boolean;
  readonly status?: string;
  readonly assignees?: readonly string[];
}

const defaultTitle = (view: CardContext): string =>
  view.toolCall === undefined
    ? "A task is waiting for your answer"
    : `Approval needed: ${view.toolCall.tool}`;

/**
 * The Slack side of a pause: posts its Block Kit card, and keeps the card true as the pause moves —
 * every lifecycle notice edits the message its `externalRef` names, once per `deliveryId`, on any pod. Put `@Channel({ target, … })` on a
 * subclass; clicks and replies come back through `slackWebhookListener` or `startSlackSocketMode`.
 */
@AllowInProcessState({
  reason:
    "Bounded per-pod deliveryId notice-dedupe cache and sent-message memory (a retried send, a replaced card)",
})
export class SlackChannel<TTarget = never> {
  readonly #options: SlackChannelOptions;
  readonly #deliveries: OnceLedger<void>;
  readonly #sent = new Map<string, SlackMessageRef>();
  readonly #logger: SlackLogger;

  constructor(options: SlackChannelOptions) {
    this.#options = options;
    this.#deliveries = new OnceLedger(options.memory ?? DEFAULT_MEMORY);
    this.#logger = options.logger ?? SILENT_LOGGER;
  }

  async send(ask: ChannelAsk<TTarget>): Promise<Outcome<TTarget>> {
    const known = this.#sent.get(ask.pauseId);
    // the old card is taken from memory before the new one is remembered: it may be the oldest one held
    const old = ask.replaces === undefined ? undefined : this.#sent.get(ask.replaces.pauseId);
    const ref = known ?? (await this.#post(ask));
    if (ask.replaces !== undefined) await this.#takeButtonsOff(ask.replaces.pauseId, old, ask);
    return ChannelOutcome.awaitReply({ externalRef: refText(ref) });
  }

  async onPauseClosed(event: ChannelPauseClosedEvent<TTarget>): Promise<void> {
    await this.#refresh(event, {
      open: false,
      status: closedStatus(event.reason, event.actor),
    });
  }

  async onPauseAnswerNotTaken(event: ChannelPauseAnswerNotTakenEvent<TTarget>): Promise<void> {
    await this.#refresh(event, {
      open: false,
      status: "Answer not taken: the run ended first",
    });
  }

  async onPauseTimeoutChanged(event: ChannelPauseTimeoutChangedEvent<TTarget>): Promise<void> {
    await this.#refresh(event, { open: true, status: deadlineStatus(event.expiresAt) });
  }

  async onPauseExpiring(event: ChannelPauseExpiringEvent<TTarget>): Promise<void> {
    await this.#refresh(event, { open: true, status: expiringStatus(event.expiresAt) });
  }

  async onPauseReassigned(event: ChannelPauseReassignedEvent<TTarget>): Promise<void> {
    await this.#refresh(event, {
      open: true,
      status: "Reassigned",
      assignees: event.assignees,
    });
  }

  async onPauseJoinFailed(event: ChannelPauseJoinFailedEvent<TTarget>): Promise<void> {
    const status = `The step failed (${event.errorCode}); its error path is running`;
    await this.#refresh(event, { open: false, status });
  }

  async #post(ask: ChannelAsk<TTarget>): Promise<SlackMessageRef> {
    const target = this.#options.channel;
    const channel = typeof target === "string" ? target : target(ask);
    const card = this.#cardOf(ask, ask.pauseId, { open: true });
    const ref = await this.#options.api.postMessage({ channel, ...card });
    this.#remember(ask.pauseId, ref);
    return ref;
  }

  #cardOf(context: CardContext, pauseId: string, shape: CardShape): Card {
    const title = (this.#options.title ?? defaultTitle)(context);
    if (!shape.open)
      return pauseCard({ ...context, title }, { pauseId, buttons: [], status: shape.status });
    const missing = missingInputOf(context.input);
    const buttons = this.#options.buttons ?? (missing === undefined ? APPROVAL_BUTTONS : []);
    const hint = missing === undefined ? undefined : howToAnswer(missing);
    return pauseCard({ ...context, title }, { pauseId, buttons, status: shape.status, hint });
  }

  /**
   * Edits the card the event's `externalRef` names, once per delivery; a failed edit is retried by the core's
   * redelivery. A notice with no usable ref edits nothing: the card is never searched for or guessed.
   */
  async #refresh(event: Notice, shape: CardShape): Promise<void> {
    const ref = event.externalRef === undefined ? undefined : refOf(event.externalRef);
    if (ref === undefined) {
      this.#logger.debug("slack.notice-without-card");
      return;
    }
    await this.#deliveries.run(
      event.deliveryId,
      async () => {
        const context = {
          input: event.input,
          toolCall: event.toolCall,
          assignees: shape.assignees,
        };
        await this.#options.api.updateMessage(ref, this.#cardOf(context, event.pauseId, shape));
      },
      () => true,
    );
  }

  /**
   * The old message of a reassigned pause loses its buttons when this pod sent it; another pod's card is edited by the
   * old pause's own `onPauseClosed` (which carries its `externalRef`). The new card is already posted, so a failure is
   * logged, not thrown.
   */
  async #takeButtonsOff(
    pauseId: string,
    ref: SlackMessageRef | undefined,
    ask: ChannelAsk<TTarget>,
  ): Promise<void> {
    try {
      if (ref === undefined) {
        this.#logger.debug("slack.replace-without-card");
        return;
      }
      const shape = { open: false, status: "Reassigned: a newer card replaces this one" };
      await this.#options.api.updateMessage(ref, this.#cardOf(ask, pauseId, shape));
    } catch {
      this.#logger.warn("slack.replace-failed");
    }
  }

  #remember(pauseId: string, ref: SlackMessageRef): void {
    this.#sent.set(pauseId, ref);
    for (const old of this.#sent.keys()) {
      if (this.#sent.size <= (this.#options.memory ?? DEFAULT_MEMORY)) break;
      this.#sent.delete(old);
    }
  }
}
