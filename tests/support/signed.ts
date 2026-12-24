import { createHmac } from "node:crypto";
import type { SlackWebhookRequest } from "../../src/index.js";

export const SIGNING_SECRET = "8f742231b10e8888abcd99yyyzzz85a5";

/** Signs `body` as Slack does at `epochSeconds`. */
export function signature(body: string, epochSeconds: number, secret = SIGNING_SECRET): string {
  return `v0=${createHmac("sha256", secret)
    .update(`v0:${String(epochSeconds)}:${body}`)
    .digest("hex")}`;
}

/** A request as Slack posts it, signed at `epochSeconds`. */
export function signedRequest(
  body: string,
  epochSeconds: number,
  contentType = "application/json",
  extra: Record<string, string> = {},
): SlackWebhookRequest {
  return {
    headers: {
      "X-Slack-Request-Timestamp": String(epochSeconds),
      "X-Slack-Signature": signature(body, epochSeconds),
      "Content-Type": contentType,
      ...extra,
    },
    body,
  };
}

/** When a click or a reply is given unless a test says so: where the tests' clocks begin. */
export const ANSWERED_AT = new Date("2026-01-05T09:00:00.000Z");

/** A time as Slack writes it. */
const tsOf = (at = ANSWERED_AT): string => (at.getTime() / 1000).toFixed(4);

export interface ClickOptions {
  readonly pauseId?: string;
  readonly actionId?: string;
  readonly userId?: string;
  readonly teamId?: string;
  readonly channel?: string;
  readonly ts?: string;
  readonly triggerId?: string;
  /** When it was clicked; default `ANSWERED_AT`. */
  readonly at?: Date;
}

/** The `block_actions` payload of a click on a card's button. */
export function clickPayload(options: ClickOptions = {}): Record<string, unknown> {
  return {
    type: "block_actions",
    trigger_id: options.triggerId ?? "trigger-1",
    user: { id: options.userId ?? "U_APPROVER", team_id: options.teamId ?? "T_ACME" },
    team: { id: options.teamId ?? "T_ACME" },
    channel: { id: options.channel ?? "C100" },
    message: { ts: options.ts ?? "111.222" },
    actions: [
      {
        action_id: options.actionId ?? "agboss_approve",
        value: options.pauseId ?? "0123456789abcdef0123456789abcdef",
        action_ts: tsOf(options.at),
      },
    ],
  };
}

/** Interactivity posts a form with a `payload` field. */
export const formOf = (payload: Record<string, unknown>): string =>
  new URLSearchParams({ payload: JSON.stringify(payload) }).toString();

/** What Slack writes with `<`, `>` or `&` of its own: an address, a mention, and one of the three escaped. */
const WRITTEN = /<(?:[@#!]|[a-z][a-z0-9+.-]*:)[^<>]*>|&(?:amp|lt|gt);/giu;

/** `text` as an event's `text`; throws for one Slack never sends: it escapes the three when a person types them. */
function onTheWire(text: string): string {
  if (/[<>&]/u.test(text.replace(WRITTEN, "")))
    throw new Error(`Slack escapes "&", "<" and ">" in a message's text: ${text}`);
  return text;
}

/** The Events API callback of a threaded reply. */
export function replyEvent(
  text: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "event_callback",
    event_id: "Ev1",
    team_id: "T_ACME",
    is_ext_shared_channel: false,
    event: {
      type: "message",
      user: "U_REPLIER",
      text: onTheWire(text),
      channel: "C100",
      ts: `${String(ANSWERED_AT.getTime() / 1000)}.000500`,
      thread_ts: "111.222",
      ...extra,
    },
  };
}
