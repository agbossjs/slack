const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

/** Text safe inside Slack mrkdwn: no link, mention or channel can be injected through it. */
export const escapeMrkdwn = (text: string): string =>
  text.replace(/[&<>]/g, (char) => ESCAPES[char] ?? char);

/** `text` cut to `max` characters, with an ellipsis when it was cut. */
export const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** A moment shown in the reader's own time zone, the ISO text as the fallback. */
export const momentOf = (at: Date): string =>
  `<!date^${String(Math.floor(at.getTime() / 1000))}^{date_short_pretty} {time}|${at.toISOString()}>`;
