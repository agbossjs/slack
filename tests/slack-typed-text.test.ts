import { describe, expect, it } from "vitest";
import { inboundOf } from "../src/dispatch/slack-inbound.js";
import { botIdsOf } from "../src/dispatch/typed-text.js";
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
  return inbound.kind === "reply" && "text" in inbound.said ? inbound.said.text : undefined;
};
/** Why the payload's words are no answer. */
const unusable = (payload: Record<string, unknown>): string | undefined => {
  const inbound = inboundOf(payload);
  return inbound.kind === "reply" && "unusable" in inbound.said ? inbound.said.unusable : undefined;
};

describe("only what the person typed is an answer", () => {
  it.each([
    ["a quoted line", "&gt; amount: 12\nwhy so much?"],
    ["quoted lines, nested ones too", "&gt; &gt; amount: 12\n&gt; and\n  &gt;x\nwhy so much?"],
    ["a quoted item of a list", "• &gt; amount: 12\nwhy so much?"],
    ["a quoted item without a space", "•&gt; amount: 12\nwhy so much?"],
    ["a code block", "```amount: 12\namount: 13```\nwhy so much?"],
    ["a code block in a quote", "&gt; ```amount: 12\namount: 13```\nwhy so much?"],
    ["a NUL character", "why so\0 much?"],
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
    const list = (border: number | string, ...items: string[]) => ({
      type: "rich_text_list",
      style: "bullet",
      border,
      elements: items.map((item) => section(words(item))),
    });
    const payload = composed(
      "• amount: 12\n• ten\n• eleven\n&gt; x",
      list(1, "amount: 12"),
      list(0, "ten", "eleven"),
      list("1", "twelve"),
    );
    expect(answerOf(payload)).toBe("ten\neleven\ntwelve");
  });

  it("ignores non-rich_text blocks and non-object entries, and handles missing elements", () => {
    const nonRich = replyEvent("ten", {
      blocks: [null, { type: "section", elements: [quote("x")] }],
    });
    expect(answerOf(nonRich)).toBe("ten");
    const sparse = composed(
      "&gt; x\n…",
      null as never,
      quote("x"),
      { type: "rich_text_section" },
      section(words("a")),
      section(words("b")),
    );
    expect(answerOf(sparse)).toBe("a\nb");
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
    ["a triple-mark quote alone", replyEvent("&gt;&gt;&gt; a\nb")],
    ["a composed quote alone", composed("&gt; amount: 12", quote("amount: 12"))],
    ["blank text", replyEvent(" \n ")],
  ])("%s is no answer", (_name, payload) => {
    expect(answerOf(payload)).toBeUndefined();
    expect(unusable(payload)).toBeUndefined();
  });

  it("keeps a triple-mark sequence inside a line instead of reading it as a quote", () => {
    expect(answerOf(replyEvent("5000 &gt;&gt;&gt; 50"))).toBe("5000 >>> 50");
  });
});

describe("an answer stands alone", () => {
  const code = (text: string) => ({ type: "rich_text_preformatted", elements: [words(text)] });

  it.each([
    ["a quote", replyEvent("5000\n&gt; or 50?")],
    ["everything after a triple mark", replyEvent("5000\n&gt;&gt;&gt; a\nb")],
    ["a code block", replyEvent("amount: 5000\n```wrong, it is 50```")],
    ["a code block on its line", replyEvent("5000 ```50```")],
    ["a quote between two answers", replyEvent("&gt; a?\n5\n&gt; b?\n6")],
    ["a composed quote", composed("5000\n&gt; 50", section(words("5000")), quote("50"))],
    ["a composed code block", composed("5000\n```50```", section(words("5000")), code("50"))],
  ])("with %s below it there is none", (_name, payload) => {
    expect(unusable(payload)).toBe("more-below");
  });

  it.each([
    ["alone", replyEvent("```amount: 5```")],
    ["below a quote", replyEvent("&gt; amount?\n```5```")],
    ["composed", composed("```5```", code("5"))],
    ["composed with a quote", composed("&gt; q\n```5```", quote("q"), code("5"))],
  ])("a value in a code block is known for one: %s", (_name, payload) => {
    expect(unusable(payload)).toBe("only-code");
  });

  it("below the mention of the bot too, and the mention is no answer above it", () => {
    const authorizations = [{ team_id: "T_ACME", user_id: "U0BOT", is_bot: true }];
    const read = (text: string) => ({ ...replyEvent(text), authorizations });
    expect(unusable(read("<@U0BOT>\n```5```"))).toBe("only-code");
    expect(answerOf(read("<@U0BOT>\n&gt; amount?\n5"))).toBeDefined();
    expect(unusable(read("<@U0BOT> 5\n&gt; amount?"))).toBe("more-below");
  });

  it("an empty code block is nothing", () => {
    expect(inboundOf(replyEvent("``` ```")).kind).toBe("ignore");
    expect(inboundOf(composed("``` ```", code(" "))).kind).toBe("ignore");
  });

  it("a struck out link keeps its mark beside a quote", () => {
    const link = { type: "link", url: "https://old.example", style: { strike: true } };
    expect(answerOf(composed("&gt; x\n…", quote("x"), section(link)))).toBe(
      "~https://old.example~",
    );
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
    { enterprise_id: null, team_id: "T_ACME", is_bot: true },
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
    expect(botIdsOf({ authorizations })).toStrictEqual(["U0BOT"]);
    expect(botIdsOf({ authorizations: [{ is_bot: true }] })).toStrictEqual([]);
  });
});
