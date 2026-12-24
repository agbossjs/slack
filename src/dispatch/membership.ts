import { verifiedActor } from "@agboss/core/channel-transport";
import type { PauseActor } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { isConversationId, isUserGroupId } from "../blocks/slack-id.js";
import type { SlackApiClient } from "../client/slack-api.js";
import { SlackApiError } from "../support/errors.js";
import { errorName } from "../support/logger.js";
import type { SlackServices } from "../support/services.js";
import { withinLimit } from "../support/time-limit.js";

/** Slack waits 3 seconds for its answer: the lookup leaves the rest of them to the recording. */
const LOOKUP_LIMIT = seconds(2);

/** The person with the groups Slack confirmed; `isUnchecked`: it confirmed none, and of one it did not say. */
export interface Membership {
  readonly actor: PauseActor;
  readonly isUnchecked: boolean;
}

/** Whether Slack lists `user` in `group` now; `undefined`: it did not say, which is no membership. */
async function isMember(
  api: SlackApiClient,
  { clock, logger }: SlackServices,
  user: string,
  group: string,
): Promise<boolean | undefined> {
  const lookup = (signal: AbortSignal): Promise<boolean> => {
    if (isConversationId(group)) return api.isInConversation(group, user, signal);
    return isUserGroupId(group) ? api.isInUserGroup(group, user, signal) : Promise.resolve(false);
  };
  try {
    return await withinLimit(
      clock,
      LOOKUP_LIMIT,
      lookup,
      () =>
        new SlackApiError(
          // Stryker disable next-line StringLiteral: SlackApiError.method is never read; only error.code is logged
          "lookup",
          "timeout",
        ),
    );
  } catch (error) {
    const reason = error instanceof SlackApiError ? error.code : errorName(error);
    logger.warn("slack.membership-unchecked", { reason });
    return undefined;
  }
}

/**
 * The person as the core takes them: proven a member of those of the pause's `groups` that Slack lists them in at this moment.
 * Nothing is remembered between two answers, and a lookup that fails, takes too long or is not allowed proves nothing.
 */
export async function membershipOf(
  api: SlackApiClient,
  services: SlackServices,
  person: PauseActor,
  groups: readonly string[],
): Promise<Membership> {
  if (groups.length === 0) return { actor: person, isUnchecked: false };
  const found = await Promise.all(groups.map((group) => isMember(api, services, person.id, group)));
  const proven = groups.filter((_, index) => found[index] === true);
  return {
    actor: verifiedActor(person, { groups: proven }),
    isUnchecked: proven.length === 0 && found.includes(undefined),
  };
}
