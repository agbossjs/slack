import { createHash } from "node:crypto";
import type { PauseActor } from "@agboss/core";
import type { SlackMessageRef } from "../client/slack-api.js";
import { asObject, textOf, type JsonObject } from "../support/json.js";

/** What a verified Slack payload asks, read down to the facts the dispatcher needs. */
export type SlackInbound =
  | {
      readonly kind: "action";
      readonly key: string;
      readonly actionId: string;
      readonly pauseId: string;
      readonly actor: PauseActor;
      readonly message: SlackMessageRef;
    }
  | {
      readonly kind: "reply";
      readonly key: string;
      readonly thread: SlackMessageRef;
      readonly text: string;
      readonly actor: PauseActor;
    }
  /** A block action whose identity or message is missing: refused, never guessed. */
  | { readonly kind: "invalid" }
  /** Something this package does not act on (another event, a bot's own message). */
  | { readonly kind: "ignore" };

const IGNORE = { kind: "ignore" } as const;
const INVALID = { kind: "invalid" } as const;

const digestOf = (payload: JsonObject): string =>
  createHash("sha256").update(JSON.stringify(payload)).digest("hex");

/** Who clicked, from the payload's `user` and `team` (an Enterprise Grid click names the team on the user). */
function clickerOf(payload: JsonObject): PauseActor | undefined {
  const user = asObject(payload.user);
  const id = textOf(user?.id);
  const orgId = textOf(asObject(payload.team)?.id) ?? textOf(user?.team_id);
  return id === undefined || orgId === undefined ? undefined : { id, orgId };
}

/** The message the click came from. */
function messageOf(payload: JsonObject): SlackMessageRef | undefined {
  const channel = textOf(asObject(payload.channel)?.id);
  const ts = textOf(asObject(payload.message)?.ts);
  return channel === undefined || ts === undefined ? undefined : { channel, ts };
}

/** The button pressed: its id, the pause id it carries, and the key of this click. */
function clickOf(
  payload: JsonObject,
): { actionId: string; pauseId: string; key: string } | undefined {
  const first = asObject(Array.isArray(payload.actions) ? payload.actions[0] : undefined);
  const actionId = textOf(first?.action_id);
  const pauseId = textOf(first?.value);
  if (actionId === undefined || pauseId === undefined) return undefined;
  const stamp = textOf(first?.action_ts) ?? digestOf(payload);
  return { actionId, pauseId, key: `a:${textOf(payload.trigger_id) ?? ""}:${stamp}` };
}

/** Reads a block-action payload (`type: "block_actions"`). */
function actionOf(payload: JsonObject): SlackInbound {
  const actor = clickerOf(payload);
  const message = messageOf(payload);
  if (actor === undefined || message === undefined) return INVALID;
  const click = clickOf(payload);
  if (click === undefined) return IGNORE;
  return { kind: "action", ...click, actor, message };
}

/** A message event that is a person's reply inside a thread; `undefined` for anything else. */
function threadedReplyOf(
  event: JsonObject,
): { thread: SlackMessageRef; text: string; userId: string } | undefined {
  if (event.type !== "message" || event.subtype !== undefined || event.bot_id !== undefined)
    return undefined;
  const ts = textOf(event.thread_ts);
  const channel = textOf(event.channel);
  const text = textOf(event.text);
  const userId = textOf(event.user);
  if (ts === undefined || channel === undefined || text === undefined || userId === undefined)
    return undefined;
  return ts === textOf(event.ts) ? undefined : { thread: { channel, ts }, text, userId };
}

/** Reads an Events API callback: only a person's threaded reply is acted on. */
function replyOf(payload: JsonObject): SlackInbound {
  const event = asObject(payload.event);
  const reply = event === undefined ? undefined : threadedReplyOf(event);
  const teamId = textOf(payload.team_id) ?? textOf(event?.team);
  if (reply === undefined || teamId === undefined) return IGNORE;
  return {
    kind: "reply",
    key: `e:${textOf(payload.event_id) ?? digestOf(payload)}`,
    thread: reply.thread,
    text: reply.text,
    actor: { id: reply.userId, orgId: teamId },
  };
}

/** What a verified interactivity or Events API payload asks. */
export function inboundOf(payload: JsonObject): SlackInbound {
  if (payload.type === "block_actions") return actionOf(payload);
  if (payload.type === "event_callback") return replyOf(payload);
  return IGNORE;
}
