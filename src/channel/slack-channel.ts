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
import { pauseCard, type Card, type CardContext } from "../blocks/pause-card.js";
import { APPROVAL_BUTTONS, type SlackButton } from "../blocks/slack-button.js";
import type { SlackApiClient, SlackMessageRef } from "../client/slack-api.js";
import { SlackMessageUnknownError } from "../support/errors.js";
import { SILENT_LOGGER, type SlackLogger } from "../support/logger.js";
import { OnceLedger } from "../support/once-ledger.js";
import type { MessageLocator } from "./message-index.js";
import { refOf, refText } from "./message-ref.js";
import { closedStatus, deadlineStatus, expiringStatus } from "./notice-status.js";

export interface SlackChannelOptions {
  readonly api: SlackApiClient;
  /** The Slack channel (or user) id cards are posted to. */
  readonly channel: string | ((ask: { readonly assignees?: readonly string[] }) => string);
  /** How a pause's message is found when it was posted by another instance: `locatorOfApp(() => app)`. */
  readonly locate: MessageLocator;
  /** Default Approve / Reject (`ApprovalDecision`); an `@ExternalTask` lists its own answers. */
  readonly buttons?: readonly SlackButton[];
  /** The card's title from what the pause asks; default names the tool, or says a task is waiting. */
  readonly title?: (context: CardContext) => string;
  readonly logger?: SlackLogger;
  /** How many deliveries and messages are remembered in this process; default 2048. */
  readonly memory?: number;
}

const DEFAULT_MEMORY = 2048;

/** What a notice names of a pause. */
interface Notice {
  readonly pauseId: string;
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
 * every lifecycle notice edits the message once per `deliveryId`. Put `@Channel({ target, … })` on a
 * subclass; clicks and replies come back through `slackWebhookListener` or `startSlackSocketMode`.
 */
@AllowInProcessState({
  reason: "Bounded per-pod deliveryId notice-dedupe cache and sent-message memory",
})
export class SlackChannel<TTarget = never> {
  readonly #options: SlackChannelOptions;
  readonly #deliveries: OnceLedger<void>;
  readonly #sent = new Map<string, SlackMessageRef>();

  constructor(options: SlackChannelOptions) {
    this.#options = options;
    this.#deliveries = new OnceLedger(options.memory ?? DEFAULT_MEMORY);
  }

  async send(ask: ChannelAsk<TTarget>): Promise<Outcome<TTarget>> {
    const known = this.#sent.get(ask.pauseId);
    const ref = known ?? (await this.#post(ask));
    if (ask.replaces !== undefined) await this.#takeButtonsOff(ask.replaces.pauseId, ask);
    return ChannelOutcome.awaitReply({ externalRef: refText(ref) });
  }

  async onPauseClosed(event: ChannelPauseClosedEvent<TTarget>): Promise<void> {
    await this.#refresh(event, undefined, {
      open: false,
      status: closedStatus(event.reason, event.actor),
    });
  }

  async onPauseAnswerNotTaken(event: ChannelPauseAnswerNotTakenEvent<TTarget>): Promise<void> {
    await this.#refresh(event, undefined, {
      open: false,
      status: "Answer not taken: the run ended first",
    });
  }

  async onPauseTimeoutChanged(event: ChannelPauseTimeoutChangedEvent<TTarget>): Promise<void> {
    await this.#refresh(event, undefined, { open: true, status: deadlineStatus(event.expiresAt) });
  }

  async onPauseExpiring(event: ChannelPauseExpiringEvent<TTarget>): Promise<void> {
    await this.#refresh(event, undefined, { open: true, status: expiringStatus(event.expiresAt) });
  }

  async onPauseReassigned(event: ChannelPauseReassignedEvent<TTarget>): Promise<void> {
    const ref = event.externalRef === undefined ? undefined : refOf(event.externalRef);
    await this.#refresh(event, ref, {
      open: true,
      status: "Reassigned",
      assignees: event.assignees,
    });
  }

  async onPauseJoinFailed(event: ChannelPauseJoinFailedEvent<TTarget>): Promise<void> {
    const status = `The step failed (${event.errorCode}); its error path is running`;
    await this.#refresh(event, undefined, { open: false, status });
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
    const buttons = shape.open ? (this.#options.buttons ?? APPROVAL_BUTTONS) : [];
    return pauseCard({ ...context, title }, { pauseId, buttons, status: shape.status });
  }

  /** Edits the pause's message once per delivery; a failed edit is retried by the core's redelivery. */
  async #refresh(
    event: Notice,
    hint: SlackMessageRef | undefined,
    shape: CardShape,
  ): Promise<void> {
    await this.#deliveries.run(
      event.deliveryId,
      async () => {
        const ref = hint ?? (await this.#find(event.pauseId));
        if (ref === undefined) throw new SlackMessageUnknownError();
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

  /** The old message of a reassigned pause loses its buttons; the new card is already posted, so a failure is logged, not thrown. */
  async #takeButtonsOff(pauseId: string, ask: ChannelAsk<TTarget>): Promise<void> {
    try {
      const ref = await this.#find(pauseId);
      if (ref === undefined) return;
      const shape = { open: false, status: "Reassigned: a newer card replaces this one" };
      await this.#options.api.updateMessage(ref, this.#cardOf(ask, pauseId, shape));
    } catch {
      (this.#options.logger ?? SILENT_LOGGER).warn("slack.replace-failed");
    }
  }

  async #find(pauseId: string): Promise<SlackMessageRef | undefined> {
    return this.#sent.get(pauseId) ?? (await this.#options.locate(pauseId));
  }

  #remember(pauseId: string, ref: SlackMessageRef): void {
    this.#sent.set(pauseId, ref);
    for (const old of this.#sent.keys()) {
      if (this.#sent.size <= (this.#options.memory ?? DEFAULT_MEMORY)) break;
      this.#sent.delete(old);
    }
  }
}
