import type { SlackButton } from "../blocks/slack-button.js";
import type { SlackApiClient } from "../client/slack-api.js";
import type { SlackLogger } from "../support/logger.js";

/** What the webhook listener and Socket Mode share: who may answer which pause, and how. */
export interface SlackInboundOptions {
  /**
   * Tells a person why their answer was not taken, in a message only they see (`chat.postEphemeral`, scope `chat:write`), and
   * asks whether they are of the group a pause is for (`channels:read`, `groups:read`, `usergroups:read`).
   */
  readonly api: SlackApiClient;
  /** The answers a card offers, as `SlackChannelOptions.buttons`; default Approve / Reject. */
  readonly buttons?: readonly SlackButton[];
  /**
   * The `@Channel` name of the Slack channel: only pauses asked through it are answered, so one asked through
   * another channel (Telegram, GitHub) cannot be answered from Slack. With several Slack channels, one listener
   * each. It is also the name the inbound metric is told of.
   */
  readonly channelName: string;
  /** Only these workspaces' people may answer (`team.id`); absent: any workspace of the Slack app. */
  readonly allowedTeamIds?: readonly string[];
  /**
   * The tenant a pause must be of, when the application knows it (a routing table): a click or a reply to another tenant's is
   * not taken. Absent, or `undefined` for this pause: the pause found says whose it is.
   */
  readonly resolveTenantId?: (pauseId: string) => string | undefined | Promise<string | undefined>;
  /**
   * The listener serves every tenant of an application with a `tenantContext`: the pause found says whose it is. Required
   * there, beside `resolveTenantId` too (a reply names a message and no pause id): without it the listener does not start.
   */
  readonly allTenants?: true | undefined;
  /** Where a payload set aside is reported; default the application's `Logger` (`app.resolve(Logger)`). */
  readonly logger?: SlackLogger;
  /** How many payloads are remembered in this process for retry deduplication; default 2048. */
  readonly memory?: number;
}
