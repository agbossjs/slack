import { clip, escapeMrkdwn } from "./mrkdwn.js";
import type { SlackBlock } from "./slack-block.js";
import type { SlackButton } from "./slack-button.js";

/** What a card shows of a pause. `input` is already masked by the framework. */
export interface CardContext {
  readonly input: unknown;
  readonly toolCall?: { readonly tool: string; readonly summary?: string };
  readonly assignees?: readonly string[];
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
const MAX_VALUE = 300;
const MAX_SECTION = 2900;
const USER_ID = /^[UW][A-Z0-9]{2,}$/;

const valueText = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);

function fieldLines(input: unknown): string[] {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return [escapeMrkdwn(clip(valueText(input), MAX_VALUE))];
  return Object.entries(input)
    .slice(0, MAX_FIELDS)
    .map(
      ([key, value]) =>
        `*${escapeMrkdwn(key)}:* ${escapeMrkdwn(clip(valueText(value), MAX_VALUE))}`,
    );
}

function bodyOf(view: CardView): string {
  const lines = fieldLines(view.input);
  if (view.toolCall !== undefined) {
    const summary = view.toolCall.summary === undefined ? "" : ` — ${view.toolCall.summary}`;
    lines.unshift(escapeMrkdwn(clip(`Tool: ${view.toolCall.tool}${summary}`, MAX_VALUE)));
  }
  const people = view.assignees?.filter((one) => USER_ID.test(one));
  if (people !== undefined && people.length > 0)
    lines.push(`For: ${people.map((id) => `<@${id}>`).join(" ")}`);
  return clip(lines.join("\n"), MAX_SECTION) || " ";
}

const buttonOf = (pauseId: string, button: SlackButton): SlackBlock => ({
  type: "button",
  action_id: button.actionId,
  text: { type: "plain_text", text: button.label },
  value: pauseId,
  ...(button.style === undefined ? {} : { style: button.style }),
});

/**
 * The card of a pause: its title, what it asks, a status line when there is one, and — while the
 * pause can still be answered — the buttons. A card with no buttons is final.
 */
export function pauseCard(
  view: CardView,
  extras: {
    readonly pauseId: string;
    readonly buttons: readonly SlackButton[];
    readonly status?: string;
  },
): Card {
  const blocks: SlackBlock[] = [
    { type: "header", text: { type: "plain_text", text: clip(view.title, 150) } },
    { type: "section", text: { type: "mrkdwn", text: bodyOf(view) } },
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
  return { text: clip(view.title, 150), blocks };
}
