import { describe, expect, it } from "vitest";
import { inboundOf } from "../src/dispatch/slack-inbound.js";
import { replyEvent } from "./support/signed.js";

const section = (...elements: object[]) => ({ type: "rich_text_section", elements });
const words = (text: string) => ({ type: "text", text });
const quote = (text: string) => ({ type: "rich_text_quote", elements: [words(text)] });
/** A message as Slack's composer sends it: `text`, and the same as one `rich_text` block. */
const composed = (text: string, ...elements: object[]) =>
  replyEvent(text, { blocks: [{ type: "rich_text", block_id: "b1", elements }] });

/** The answer the payload carries; `undefined`: it is none. */
const answerOf = (payload: Record<string, unknown>): string | undefined => {
  const inbound = inboundOf(payload);
  return inbound.kind === "reply" ? inbound.text : undefined;
};

describe("only what the person typed is an answer", () => {
  it.each([
    ["a quoted line", "&gt; amount: 12\nwhy so much?"],
    ["quoted lines, nested ones too", "&gt; &gt; amount: 12\n&gt; and\n  &gt;x\nwhy so much?"],
    ["a quoted item of a list", "• &gt; amount: 12\nwhy so much?"],
    ["a quote below", "why so much?\n&gt; amount: 12"],
    ["everything after a triple mark", "why so much?\n&gt;&gt;&gt; amount: 12\namount: 13"],
    ["a code block", "```amount: 12\namount: 13```\nwhy so much?"],
    ["a code block in a quote", "&gt; ```amount: 12\namount: 13```\nwhy so much?"],
  ])("%s is left out of a plain text", (_name, text) => {
    expect(answerOf(replyEvent(text))).toBe("why so much?");
  });

  it("the quotes and the code of a composed message are left out by its blocks, where a quote's end is certain", () => {
    const payload = composed(
      "&gt; amount: 12\namount: 13\n```amount: 14```\nwhy so much?",
      quote("amount: 12\namount: 13"),
      { type: "rich_text_preformatted", elements: [words("amount: 14")], border: 0 },
      section(words("why so much?")),
    );
    expect(answerOf(payload)).toBe("why so much?");
  });

  it("a list inside a quote has a border, and is left out; the person's own list is not", () => {
    const list = (border: number, item: string) => ({
      type: "rich_text_list",
      style: "bullet",
      border,
      elements: [section(words(item))],
    });
    const payload = composed("• amount: 12\n• ten\n&gt; x", list(1, "amount: 12"), list(0, "ten"));
    expect(answerOf(payload)).toBe("ten");
  });

  it("a composed message keeps its mentions and marks as Slack's own text spells them, and its words and links as they were typed", () => {
    const payload = composed(
      "&gt; x\n…",
      quote("x"),
      section(
        words("a < b & c > d "),
        { type: "link", url: "https://acme.test/1", text: "one" },
        words(" "),
        { type: "link", url: "https://acme.test/2?a=1&b=2" },
        words(" "),
        { type: "user", user_id: "U1" },
        { type: "channel", channel_id: "C1" },
        { type: "emoji", name: "ok" },
        { type: "date", timestamp: 1, format: "{date}", fallback: "today" },
        { type: "unheard-of" },
      ),
    );
    expect(answerOf(payload)).toBe(
      "a < b & c > d one https://acme.test/2?a=1&b=2 <@U1><#C1>:ok:today<unheard-of>",
    );
  });

  it("what a composed message says beside a value is never lost, so the core sees that it is not the value alone", () => {
    const struck = { type: "text", text: "ORD-17", style: { strike: true } };
    const typed = (...elements: object[]) =>
      answerOf(composed("&gt; x\n…", quote("x"), section(...elements)));
    expect(typed(struck)).toBe("~ORD-17~");
    expect(typed({ ...struck, style: { bold: true } })).toBe("ORD-17");
    expect(typed(words("ORD-17 "), { type: "usergroup", usergroup_id: "S1" })).toBe(
      "ORD-17 <usergroup>",
    );
    expect(typed({ type: "broadcast", range: "here" }, words(" ORD-17"))).toBe(
      "<broadcast> ORD-17",
    );
  });

  it("without a quote or code the text alone is read", () => {
    expect(answerOf(composed("*ten* &amp; <@U1>", section(words("other"))))).toBe("*ten* & <@U1>");
    expect(answerOf(replyEvent("a -&gt; b"))).toBe("a -> b");
  });

  it("each character is decoded once, with a quote and without", () => {
    expect(answerOf(replyEvent("&amp;amp; &amp;gt; x"))).toBe("&amp; &gt; x");
    // a line that starts with a typed "&gt;" is no quote
    expect(answerOf(replyEvent("&amp;gt; x"))).toBe("&gt; x");
    expect(answerOf(composed("&gt; x\n&amp;amp;", quote("x"), section(words("&amp;"))))).toBe(
      "&amp;",
    );
  });

  it.each([
    ["a quote alone", replyEvent("&gt; amount: 12")],
    ["a composed quote alone", composed("&gt; amount: 12", quote("amount: 12"))],
    ["a code block alone", replyEvent("```amount: 12```")],
    ["blank text", replyEvent(" \n ")],
  ])("%s is no answer", (_name, payload) => {
    expect(answerOf(payload)).toBeUndefined();
  });
});

describe("a forwarded message is never an answer", () => {
  const forwarded = {
    attachments: [
      {
        is_msg_unfurl: true,
        is_share: true,
        author_id: "U_OTHER",
        channel_id: "C200",
        ts: "99.1",
        text: "amount: 12",
        message_blocks: [{ message: { blocks: [{ type: "rich_text", elements: [quote("x")] }] } }],
        fallback: "[date] someone: amount: 12",
      },
    ],
  };

  it("forwarded into the thread with no word added", () => {
    expect(answerOf(replyEvent("", forwarded))).toBeUndefined();
  });

  it("forwarded with a comment: only the comment is the person's", () => {
    expect(answerOf(replyEvent("why so much?", forwarded))).toBe("why so much?");
  });
});

describe("the leading mention of the bot", () => {
  const authorizations = [
    { enterprise_id: null, team_id: "T_ACME", user_id: "U0BOT", is_bot: true },
    { enterprise_id: null, team_id: "T_ACME", user_id: "U0PERSON", is_bot: false },
  ];
  const answer = (text: string) => answerOf({ ...replyEvent(text), authorizations });

  it.each(["<@U0BOT> ten", "<@U0BOT|agboss>: ten", "&gt; amount: 12\n<@U0BOT>, ten"])(
    "is left out of %j",
    (text) => {
      expect(answer(text)).toBe("ten");
    },
  );

  it("alone is no answer; another person's, or one inside the text, stays", () => {
    expect(answer("<@U0BOT>")).toBeUndefined();
    expect(answer("<@U0PERSON> ten")).toBe("<@U0PERSON> ten");
    expect(answer("ask <@U0BOT> ten")).toBe("ask <@U0BOT> ten");
    expect(answerOf(replyEvent("<@U0BOT> ten"))).toBe("<@U0BOT> ten");
  });
});
