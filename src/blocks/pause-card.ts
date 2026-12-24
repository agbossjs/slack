import { missingInputFacts, missingInputOf } from "./missing-input.js";
import { clip, clipMrkdwn } from "./mrkdwn.js";
import { asObject } from "../support/json.js";
import { isConversationId, isUserGroupId, isUserId } from "./slack-id.js";
import type { SlackBlock } from "./slack-block.js";
import type { SlackButton } from "./slack-button.js";

/** What a card shows of a pause. `input` is already masked by the framework. */
export interface CardContext {
  readonly input: unknown;
  readonly toolCall?: { readonly tool: string; readonly summary?: string };
  readonly assignees?: readonly string[];
  readonly assigneeGroups?: readonly string[];
}

/** A card's context and its title. */
export interface CardView extends CardContext {
  readonly title: string;
}

export interface Card {
  readonly text: string;
  readonly blocks: readonly SlackBlock[];
}

const MAX_FIELDS = 10;
const MAX_KEY = 100;
const MAX_VALUE = 300;
/** What a reply must look like: longer than a value, for it may name every missing field. */
const MAX_HINT = 900;
const MAX_PEOPLE = 20;
/** Slack takes 3000 characters in a section. */
const MAX_SECTION = 2900;

const valueText = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);

const fieldLine = ([key, value]: readonly [string, unknown]): string =>
  `*${clipMrkdwn(key, MAX_KEY)}:* ${clipMrkdwn(valueText(value), MAX_VALUE)}`;

function fieldLines(input: unknown): string[] {
  const missing = missingInputOf(input);
  if (missing !== undefined) return missingInputFacts(missing).map(fieldLine);
  const fields = asObject(input);
  return fields === undefined
    ? [clipMrkdwn(valueText(input), MAX_VALUE)]
    : Object.entries(fields).map(fieldLine);
}

const hiddenLine = (count: number): string =>
  `_and ${String(count)} more field${count === 1 ? "" : "s"} not shown_`;

/** The first lines that fit in `room` characters, whole, and how many do not: a card never hides a field in silence. */
function fitted(lines: readonly string[], room: number): string[] {
  const shown: string[] = [];
  let left = room;
  for (const line of lines.slice(0, MAX_FIELDS)) {
    left -= line.length + 1;
    if (left < 0) break;
    shown.push(line);
  }
  const hidden = lines.length - shown.length;
  return hidden === 0 ? shown : [...shown, hiddenLine(hidden)];
}

function toolLine(toolCall: CardContext["toolCall"]): string[] {
  if (toolCall === undefined) return [];
  const summary = toolCall.summary === undefined ? "" : ` — ${toolCall.summary}`;
  return [clipMrkdwn(`Tool: ${toolCall.tool}${summary}`, MAX_VALUE)];
}

/** A group as Slack shows it by name; one that is no channel and no user group has none. */
function groupMention(id: string): string[] {
  if (isConversationId(id)) return [`<#${id}>`];
  return isUserGroupId(id) ? [`<!subteam^${id}>`] : [];
}

function peopleLine({ assignees, assigneeGroups }: CardContext): string[] {
  const people = [
    ...(assigneeGroups?.flatMap(groupMention) ?? []),
    ...(assignees?.filter(isUserId).map((id) => `<@${id}>`) ?? []),
  ];
  if (people.length === 0) return [];
  const named = people.slice(0, MAX_PEOPLE);
  const others = people.length - named.length;
  return [`For: ${named.join(" ")}${others === 0 ? "" : ` and ${String(others)} more`}`];
}

function bodyOf(view: CardView, hint: string | undefined): string {
  const head = toolLine(view.toolCall);
  const tail = hint === undefined ? [] : [clipMrkdwn(hint, MAX_HINT)];
  tail.push(...peopleLine(view));
  const around = [...head, hiddenLine(Number.MAX_SAFE_INTEGER), ...tail].join("\n").length + 1;
  const fields = fitted(fieldLines(view.input), MAX_SECTION - around);
  return [...head, ...fields, ...tail].join("\n") || " ";
}

const buttonOf = (pauseId: string, button: SlackButton): SlackBlock => ({
  type: "button",
  action_id: button.actionId,
  text: { type: "plain_text", text: button.label },
  value: pauseId,
  ...(button.style === undefined ? {} : { style: button.style }),
});

/**
 * The card of a pause: its title, what it asks (and how many fields it leaves out), a status line when there is one, and — while the
 * pause can still be answered — the buttons. A card with no buttons is final.
 */
export function pauseCard(
  view: CardView,
  extras: {
    readonly pauseId: string;
    readonly buttons: readonly SlackButton[];
    readonly status?: string;
    /** How the pause is answered when no button does it: a line of plain text after the fields. */
    readonly hint?: string;
  },
): Card {
  const blocks: SlackBlock[] = [
    { type: "header", text: { type: "plain_text", text: clip(view.title, 150) } },
    { type: "section", text: { type: "mrkdwn", text: bodyOf(view, extras.hint), verbatim: true } },
  ];
  if (extras.status !== undefined)
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: clip(extras.status, MAX_SECTION) }],
    });
  if (extras.buttons.length > 0)
    blocks.push({
      type: "actions",
      elements: extras.buttons.map((button) => buttonOf(extras.pauseId, button)),
    });
  return { text: clipMrkdwn(view.title, 150), blocks };
}
