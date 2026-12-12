/** A required setting is missing or empty. The message names the setting, never its value. */
export class SlackConfigError extends Error {
  constructor(readonly setting: string) {
    super(`@agboss/slack: ${setting} is missing or empty`);
    this.name = "SlackConfigError";
  }
}

/** A Slack Web API call failed. `code` is Slack's own error code (`channel_not_found`) or `http_<status>`. */
export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
  ) {
    super(`slack ${method} failed: ${code}`);
    this.name = "SlackApiError";
  }
}

/** A lifecycle notice named a pause whose Slack message this channel cannot find. */
export class SlackMessageUnknownError extends Error {
  constructor() {
    super("@agboss/slack: the pause's Slack message is unknown, so it cannot be updated");
    this.name = "SlackMessageUnknownError";
  }
}
