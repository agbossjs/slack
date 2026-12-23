const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

/** Text safe inside Slack mrkdwn: no link, mention or channel can be injected through it. */
export const escapeMrkdwn = (text: string): string =>
  text.replace(/[&<>]/g, (char) => ESCAPES[char] ?? char);

/** `text` cut to `max` characters, with an ellipsis when it was cut; a character is never cut in half. */
export const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;

/** `text` escaped, at most `max` characters of mrkdwn: neither a character nor an entity is cut in half. */
export function clipMrkdwn(text: string, max: number): string {
  const whole = escapeMrkdwn(text);
  if (whole.length <= max) return whole;
  let cut = "";
  for (const char of text) {
    const next = cut + escapeMrkdwn(char);
    if (next.length >= max) break;
    cut = next;
  }
  return `${cut}…`;
}

/** A moment shown in the reader's own time zone, the ISO text as the fallback. */
export const momentOf = (at: Date): string =>
  `<!date^${String(Math.floor(at.getTime() / 1000))}^{date_short_pretty} {time}|${at.toISOString()}>`;
