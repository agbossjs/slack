import { createHash } from "node:crypto";
import type { PauseActor } from "@agboss/core";
import type { SlackMessageRef } from "../client/slack-api.js";
import { asObject, textOf, type JsonObject } from "../support/json.js";
import { botIdsOf, typedReplyOf, type TypedReply } from "./typed-text.js";

/** Who acted, as Slack names them: always with a team. */
export interface SlackActor extends PauseActor {
  readonly orgId: string;
}

/** What a verified Slack payload asks, read down to the facts the dispatcher needs. */
export type SlackInbound =
  | {
      readonly kind: "action";
      readonly key: string;
      readonly actionId: string;
      readonly pauseId: string;
      readonly actor: SlackActor;
      /** The team the envelope names; it may differ from the user's own in a shared (Slack Connect) channel. */
      readonly envelopeTeamId?: string;
      readonly message: SlackMessageRef;
      /** When Slack says the person clicked; no time at all when it does not, and then it is not retried. */
      readonly answeredAt: Date;
    }
  | {
      readonly kind: "reply";
      readonly key: string;
      readonly thread: SlackMessageRef;
      /** The words that answer, or why they do not. */
      readonly said: TypedReply;
      readonly actor: SlackActor;
      readonly envelopeTeamId?: string;
      readonly answeredAt: Date;
    }
  /** A block action whose identity or message is missing: refused, never guessed. */
  | { readonly kind: "invalid" }
  /** Something this package does not act on (another event, a bot's own message). */
  | { readonly kind: "ignore" };

const IGNORE = { kind: "ignore" } as const;
const INVALID = { kind: "invalid" } as const;

const digestOf = (payload: JsonObject): string =>
  createHash("sha256").update(JSON.stringify(payload)).digest("hex");

/** A person with the team of their own, never one that only the envelope names, and the envelope's. */
interface Person {
  readonly actor: SlackActor;
  readonly envelopeTeamId?: string;
}

function personOf(
  id: string | undefined,
  userTeam: string | undefined,
  envelopeTeam: string | undefined,
): Person | undefined {
  if (id === undefined || userTeam === undefined) return undefined;
  return {
    actor: { id, orgId: userTeam },
    ...(envelopeTeam === undefined ? {} : { envelopeTeamId: envelopeTeam }),
  };
}

/** Who clicked. The envelope's `team` is where the app is installed: a user with no `team_id` is not known to be of it. */
function clickerOf(payload: JsonObject): Person | undefined {
  const user = asObject(payload.user);
  return personOf(textOf(user?.id), textOf(user?.team_id), textOf(asObject(payload.team)?.id));
}

/** The message the click came from. */
function messageOf(payload: JsonObject): SlackMessageRef | undefined {
  const channel = textOf(asObject(payload.channel)?.id);
  const ts = textOf(asObject(payload.message)?.ts);
  return channel === undefined || ts === undefined ? undefined : { channel, ts };
}

/** Slack's own time of a click or a message (`<epoch seconds>.<sequence>`): the same at every delivery. */
const timeOf = (ts: string | undefined): Date => new Date(Number(ts) * 1000);

interface Click {
  readonly actionId: string;
  readonly pauseId: string;
  readonly key: string;
  readonly answeredAt: Date;
}

/** The button pressed: its id, the pause id it carries, the key of this click and its time. */
function clickOf(payload: JsonObject): Click | undefined {
  const first = asObject(Array.isArray(payload.actions) ? payload.actions[0] : undefined);
  if (first === undefined) return undefined;
  const actionId = textOf(first.action_id);
  const pauseId = textOf(first.value);
  if (actionId === undefined || pauseId === undefined) return undefined;
  const ts = textOf(first.action_ts);
  const key = `a:${textOf(payload.trigger_id) ?? ""}:${ts ?? digestOf(payload)}`;
  return { actionId, pauseId, key, answeredAt: timeOf(ts) };
}

/** Reads a block-action payload (`type: "block_actions"`). */
function actionOf(payload: JsonObject): SlackInbound {
  const person = clickerOf(payload);
  const message = messageOf(payload);
  if (person === undefined || message === undefined) return INVALID;
  const click = clickOf(payload);
  if (click === undefined) return IGNORE;
  return { kind: "action", ...click, ...person, message };
}

/** A message of a person: plain, or a thread reply "also sent to the channel"; no edit, join or other subtype, no bot. */
const isPersonsMessage = (event: JsonObject): boolean =>
  event.type === "message" &&
  (event.subtype === undefined || event.subtype === "thread_broadcast") &&
  event.bot_id === undefined;

/** A message event that is a person's typed reply inside a thread; `undefined` for anything else. */
function threadedReplyOf(
  event: JsonObject,
  botIds: readonly (string | undefined)[],
):
  | {
      thread: SlackMessageRef;
      said: TypedReply;
      userId: string | undefined;
      userTeam: string | undefined;
    }
  | undefined {
  if (!isPersonsMessage(event)) return undefined;
  const ts = textOf(event.thread_ts);
  const channel = textOf(event.channel);
  const said = typedReplyOf(event, botIds);
  const userId = textOf(event.user);
  if (ts === undefined || channel === undefined || said === undefined) return undefined;
  if (ts === textOf(event.ts)) return undefined;
  const userTeam = textOf(event.user_team) ?? textOf(event.team);
  return { thread: { channel, ts }, said, userId, userTeam };
}

/** Reads an Events API callback: only a person's threaded reply is acted on. */
function replyOf(payload: JsonObject): SlackInbound {
  const event = asObject(payload.event);
  if (event === undefined) return IGNORE;
  const reply = threadedReplyOf(event, botIdsOf(payload));
  if (reply === undefined) return IGNORE;
  const envelopeTeam = textOf(payload.team_id);
  // only where Slack says that nobody from outside is in the channel is a person with no team one of ours
  const ownTeam = payload.is_ext_shared_channel === false ? envelopeTeam : undefined;
  const person = personOf(reply.userId, reply.userTeam ?? ownTeam, envelopeTeam);
  if (person === undefined) return IGNORE;
  return {
    ...person,
    kind: "reply",
    key: `e:${textOf(payload.event_id) ?? digestOf(payload)}`,
    thread: reply.thread,
    said: reply.said,
    answeredAt: timeOf(textOf(event.ts)),
  };
}

/** What a verified interactivity or Events API payload asks. */
export function inboundOf(payload: JsonObject): SlackInbound {
  if (payload.type === "block_actions") return actionOf(payload);
  if (payload.type === "event_callback") return replyOf(payload);
  return IGNORE;
}
