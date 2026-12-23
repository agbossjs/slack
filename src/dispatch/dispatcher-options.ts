import type { SlackButton } from "../blocks/slack-button.js";
import type { SlackApiClient } from "../client/slack-api.js";
import type { SlackLogger } from "../support/logger.js";

/** What the webhook listener and Socket Mode share: who may answer which pause, and how. */
export interface SlackInboundOptions {
  /** Tells a person why their answer was not taken, in a message only they see (`chat.postEphemeral`, scope `chat:write`). */
  readonly api: SlackApiClient;
  /** The answers a card offers, as `SlackChannelOptions.buttons`; default Approve / Reject. */
  readonly buttons?: readonly SlackButton[];
  /**
   * The `@Channel` name of the Slack channel: a pause asked through another channel (Telegram, GitHub)
   * cannot be answered from Slack. Strongly advised; with several Slack channels, one listener each.
   * It is also the name the inbound metric is told of (`"slack"` when absent).
   */
  readonly channelName?: string;
  /** Only these workspaces' people may answer (`team.id`); absent: any workspace of the Slack app. */
  readonly allowedTeamIds?: readonly string[];
  /**
   * The tenant of a pause when the application knows it better than its listing (a routing table);
   * absent: found by `listPauses({ allTenants: true, pauseId })`.
   */
  readonly resolveTenantId?: (pauseId: string) => string | undefined | Promise<string | undefined>;
  /** Where a payload set aside is reported; default the application's `Logger` (`app.resolve(Logger)`). */
  readonly logger?: SlackLogger;
  /** How many payloads are remembered in this process for retry deduplication; default 2048. */
  readonly memory?: number;
}
