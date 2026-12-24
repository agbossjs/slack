import { asObject, textOf, type JsonObject } from "../support/json.js";
import { asTyped } from "./slack-text.js";

/**
 * What a person typed in a message. A card shows a line that would answer it, so a person who quotes it and asks "why so
 * much?" must not be read as having answered with the quoted line: quotes, code blocks and the leading mention of the
 * bot are left out, and Slack's own spelling of characters and addresses is undone last (`asTyped`). A forwarded message is an attachment, which is never read. `undefined`: nothing typed is left.
 */
export function typedTextOf(event: JsonObject, botIds: readonly string[]): string | undefined {
  const rich = blocksOf(event);
  // the blocks say where a quote ends; the text alone may not mark every line of it
  const typed = rich.some(isCited) ? typedIn(rich) : withoutCited(textOf(event.text) ?? "");
  return textOf(asTyped(withoutMention(typed.trim(), botIds)));
}

/** The bot users Slack delivered the event to. */
export const botIdsOf = (payload: JsonObject): readonly string[] =>
  objectsOf(payload.authorizations).flatMap((one) => {
    const id = textOf(one.user_id);
    return one.is_bot === true && id !== undefined ? [id] : [];
  });

const CODE_BLOCK = /```[\s\S]*?```/gu;
/** `>>>` at the start of a line quotes everything after it. */
const QUOTED_REST = /^[ \t]*(?:&gt;|>){3}[\s\S]*/mu;
/** A quoted line, also as an item of a list. */
const QUOTED_LINE = /^[ \t]*(?:[•◦▪][ \t]*)*(?:&gt;|>).*$/gmu;

const withoutCited = (text: string): string =>
  text.replace(CODE_BLOCK, "\n").replace(QUOTED_REST, "").replace(QUOTED_LINE, "");

function withoutMention(text: string, botIds: readonly string[]): string {
  const [mention, id] = /^<@([A-Z0-9]+)(?:\|[^>]*)?>[,:]?\s*/u.exec(text) ?? [];
  if (mention === undefined || id === undefined || !botIds.includes(id)) return text;
  return text.slice(mention.length);
}

const objectsOf = (value: unknown): readonly JsonObject[] =>
  Array.isArray(value)
    ? value.map((one: unknown) => asObject(one)).filter((one) => one !== undefined)
    : [];

/** The parts of the message Slack's composer wrote: sections, lists, quotes and code blocks. */
const blocksOf = (event: JsonObject): readonly JsonObject[] =>
  objectsOf(event.blocks)
    .filter((block) => block.type === "rich_text")
    .flatMap((block) => objectsOf(block.elements));

/** A quote, a code block, or a list inside a quote, which Slack gives a border. */
const isCited = ({ type, border }: JsonObject): boolean =>
  type === "rich_text_quote" ||
  type === "rich_text_preformatted" ||
  (typeof border === "number" && border > 0);

const typedIn = (parts: readonly JsonObject[]): string =>
  parts
    .filter((part) => !isCited(part))
    .map((part) =>
      part.type === "rich_text_list"
        ? objectsOf(part.elements).map(lineOf).join("\n")
        : lineOf(part),
    )
    .join("\n");

const lineOf = (section: JsonObject): string => objectsOf(section.elements).map(spelled).join("");

const escaped = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const named = (element: JsonObject, field: string): string => textOf(element[field]) ?? "";

/**
 * Words, struck out ones marked as in a message's `text`. An element with no words is named, never dropped: the core must
 * not take what is beside it for the whole answer.
 */
function wordsOf(element: JsonObject): string {
  const text = textOf(element.text) ?? textOf(element.fallback);
  if (text === undefined) return `<${named(element, "type")}>`;
  return asObject(element.style)?.strike === true ? `~${escaped(text)}~` : escaped(text);
}

/** An element as Slack spells it in a message's `text`; plain words are the `default`. */
function spelled(element: JsonObject): string {
  switch (element.type) {
    case "link":
      return linkOf(named(element, "url"), named(element, "text"));
    case "user":
      return `<@${named(element, "user_id")}>`;
    case "channel":
      return `<#${named(element, "channel_id")}>`;
    case "emoji":
      return `:${named(element, "name")}:`;
    default:
      return wordsOf(element);
  }
}

const linkOf = (url: string, text: string): string =>
  text === "" ? `<${escaped(url)}>` : `<${escaped(url)}|${escaped(text)}>`;
