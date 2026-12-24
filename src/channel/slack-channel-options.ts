import type { PauseAssignment } from "@agboss/core";
import type { CardContext } from "../blocks/pause-card.js";
import type { SlackButton } from "../blocks/slack-button.js";
import type { SlackApiClient } from "../client/slack-api.js";
import type { SlackLogger } from "../support/logger.js";

export interface SlackChannelOptions {
  readonly api: SlackApiClient;
  /** The Slack channel (or user) id cards are posted to; a function chooses it by whom the pause is for. */
  readonly channel: string | ((ask: PauseAssignment) => string);
  /**
   * The one workspace (`T…`) whose people may answer: the core refuses everybody else's answer, and a pause for another
   * workspace fails at the ask. Absent: any workspace the listener allows.
   */
  readonly teamId?: string;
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
