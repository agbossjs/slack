/** A required setting is missing or empty. The message names the setting, never its value. */
export class SlackConfigError extends Error {
  constructor(readonly setting: string) {
    super(`@agboss/slack: ${setting} is missing or empty`);
    this.name = "SlackConfigError";
  }
}

/** A Slack Web API call failed. `code` is Slack's own error code (`channel_not_found`), `http_<status>` or `timeout`. */
export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
  ) {
    super(`slack ${method} failed: ${code}`);
    this.name = "SlackApiError";
  }
}
