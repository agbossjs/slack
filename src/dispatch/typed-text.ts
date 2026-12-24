import { asObject, textOf, type JsonObject } from "../support/json.js";
import { asTyped } from "./slack-text.js";

/**
 * Why a reply cannot be taken: `more-below`, a quote or a code block stands below its words and may take them back;
 * `only-code`, all there is stands in a code block.
 */
export type UnusableReply = "more-below" | "only-code";

/** What a person typed: words that answer, or why they are no answer. */
export type TypedReply = { readonly text: string } | { readonly unusable: UnusableReply };

/** A message in two: `typed`, all that is not cited, and of it what stands `above` the last thing cited. */
interface Split {
  readonly typed: string;
  readonly above: string;
  /** Something stands in a code block. */
  readonly hasCode: boolean;
}

/**
 * What a person typed in a message. A card shows a line that would answer it, so a person who quotes it and asks "why so
 * much?" must not be read as having answered with the quoted line: the quotes and code blocks above the words and the
 * leading mention of the bot are left out, and Slack's own spelling of characters and addresses is undone last
 * (`asTyped`). A forwarded message is an attachment, which is never read. `undefined`: nothing typed is left.
 */
export function typedReplyOf(event: JsonObject, botIds: readonly string[]): TypedReply | undefined {
  const rich = blocksOf(event);
  // the blocks say where a quote ends; the text alone may not mark every line of it
  const split = rich.some(isCited) ? splitBlocks(rich) : splitText(textOf(event.text) ?? "");
  const wordsOf = (part: string): string => withoutMention(part.trim(), botIds);
  const text = textOf(asTyped(wordsOf(split.typed)));
  if (text === undefined) return split.hasCode ? { unusable: "only-code" } : undefined;
  return wordsOf(split.above) === "" ? { text } : { unusable: "more-below" };
}

/** The bot users Slack delivered the event to. */
export const botIdsOf = (payload: JsonObject): readonly string[] =>
  objectsOf(payload.authorizations).flatMap((one) => {
    const id = textOf(one.user_id);
    return one.is_bot === true && id !== undefined ? [id] : [];
  });

const CODE_BLOCK = /```([\s\S]*?)```/gu;
/** Stands for a code block while quotes are looked for; Slack takes this character out of a message. */
const CODE = "\0";
/**
 * What is cited: a code block; everything after a `>>>` at the start of a line; a quoted line, also as an item of a list.
 */
const CITED = /\0|^[ \t]*(?:&gt;|>){3}[\s\S]*|^[ \t]*(?:[•◦▪][ \t]*)*(?:&gt;|>)[^\n]*/gmu;

function splitText(text: string): Split {
  let hasCode = false;
  const marked = text.replaceAll(CODE, "").replace(CODE_BLOCK, (_, code: string) => {
    hasCode ||= code.trim() !== "";
    return `\n${CODE}\n`;
  });
  const last = [...marked.matchAll(CITED)].at(-1);
  const without = (part: string): string => part.replace(CITED, "");
  return { typed: without(marked), above: without(marked.slice(0, last?.index ?? 0)), hasCode };
}

function withoutMention(text: string, botIds: readonly string[]): string {
  const match = /^<@([A-Z0-9]+)(?:\|[^>]*)?>[,:]?\s*/u.exec(text);
  if (match === null) return text;
  // Stryker disable next-line StringLiteral: group 1 ([A-Z0-9]+) always captures a string when the regex matches
  if (!botIds.includes(match[1] ?? "")) return text;
  return text.slice(match[0].length);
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

const splitBlocks = (parts: readonly JsonObject[]): Split => ({
  typed: typedIn(parts),
  above: typedIn(parts.slice(0, parts.findLastIndex(isCited))),
  hasCode: parts.some(
    (part) => part.type === "rich_text_preformatted" && lineOf(part).trim() !== "",
  ),
});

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

/** Words. An element with none is named, never dropped: the core must not take what is beside it for the whole answer. */
function wordsOf(element: JsonObject): string {
  const text = textOf(element.text) ?? textOf(element.fallback);
  return text === undefined ? `<${named(element, "type")}>` : escaped(text);
}

/** An element as Slack spells it in a message's `text`, with the marks of what is struck out. */
const spelled = (element: JsonObject): string =>
  asObject(element.style)?.strike === true ? `~${plain(element)}~` : plain(element);

/** Plain words are the `default`. */
function plain(element: JsonObject): string {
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
