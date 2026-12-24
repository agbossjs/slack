import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { clip, clipMrkdwn } from "../src/blocks/mrkdwn.js";
import { pauseCard } from "../src/blocks/pause-card.js";
import { SlackChannel, type SlackChannelOptions } from "../src/index.js";
import { FakeSlack, actionsOf } from "./support/fake-slack.js";

const PAUSE = "0123456789abcdef0123456789abcdef";
const bare = { pauseId: PAUSE, buttons: [] };

interface Section {
  readonly text: { readonly text: string; readonly verbatim?: boolean };
}
const linesOf = (view: object, hint?: string): string[] => {
  const card = pauseCard({ title: "t", input: {}, ...view }, { ...bare, hint });
  return (card.blocks as readonly Partial<Section>[])[1]?.text?.text.split("\n") ?? [];
};
const fieldsOf = (count: number, value = "v"): Record<string, string> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${String(i)}`, value]));

describe("a card never hides a field in silence", () => {
  it("says how many fields it does not show", () => {
    expect(linesOf({ input: fieldsOf(10) })).toHaveLength(10);
    expect(linesOf({ input: fieldsOf(11) }).slice(9)).toStrictEqual([
      "*k9:* v",
      "_and 1 more field not shown_",
    ]);
    expect(linesOf({ input: fieldsOf(13) }).at(-1)).toBe("_and 3 more fields not shown_");
  });

  it("drops whole fields, and counts them, when the section would pass Slack's limit", () => {
    const lines = linesOf({ input: fieldsOf(10, "v".repeat(300)), assignees: ["U0BOSS"] });
    expect(lines.join("\n").length).toBeLessThanOrEqual(2900);
    expect(lines.slice(-2)).toStrictEqual(["_and 1 more field not shown_", "For: <@U0BOSS>"]);
    expect(lines.slice(0, -2)).toStrictEqual(
      Array.from({ length: 9 }, (_, i) => `*k${String(i)}:* ${"v".repeat(300)}`),
    );
  });

  it("shows every field when they fill the section to the last character, and drops one when it is one longer", () => {
    const hint = "Reply in this thread";
    // the room is kept for the longest line on hidden fields, so that it always fits
    const longest = `_and ${String(Number.MAX_SAFE_INTEGER)} more fields not shown_`;
    const room = 2900 - `${longest}\n${hint}\n`.length;
    const full = fieldsOf(9, "v".repeat(300));
    const used = Object.keys(full).length * ("*k0:* ".length + 300 + 1);
    const rest = room - used - "*k9:* \n".length;
    const last = (length: number) => ({ input: { ...full, k9: "v".repeat(length) } });
    expect(rest).toBeGreaterThan(0);
    expect(rest).toBeLessThan(300);
    expect(linesOf(last(rest), hint).slice(-2)).toStrictEqual([`*k9:* ${"v".repeat(rest)}`, hint]);
    expect(linesOf(last(rest + 1), hint).slice(-2)).toStrictEqual([
      "_and 1 more field not shown_",
      hint,
    ]);
  });

  it("names nobody when the pause is for nobody", () => {
    expect(linesOf({ input: { a: 1 } })).toStrictEqual(["*a:* 1"]);
  });

  it("stays inside the limit with every part at its longest, markup characters included", () => {
    const long = "&".repeat(5000);
    const input = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`${String(i)}${long}`, long]),
    );
    const people = Array.from({ length: 50 }, (_, i) => `U0PERSON${String(i)}`);
    const view = { input, toolCall: { tool: long, summary: long }, assignees: people };
    const lines = linesOf(view, long);
    expect(lines.join("\n").length).toBeLessThanOrEqual(2900);
    expect(lines.at(-1)?.startsWith("For: <@U0PERSON0> ")).toBe(true);
    expect(lines.at(-1)?.endsWith("<@U0PERSON19> and 30 more")).toBe(true);
    // no entity is cut in half: every & begins a whole one
    expect(lines.join("\n").replaceAll("&amp;", "")).not.toContain("&");
  });
});

describe("a card's text carries no markup of its input", () => {
  it("escapes the notification text; the header is plain text and stays as written", () => {
    const card = pauseCard({ title: "Refund for <!channel> & co", input: {} }, bare);
    expect(card.text).toBe("Refund for &lt;!channel&gt; &amp; co");
    expect(card.blocks[0]).toStrictEqual({
      type: "header",
      text: { type: "plain_text", text: "Refund for <!channel> & co" },
    });
  });

  it("asks Slack to link nothing by itself: the section is verbatim", () => {
    const card = pauseCard({ title: "t", input: { site: "evil.example" } }, bare);
    expect(card.blocks[1]).toStrictEqual({
      type: "section",
      text: { type: "mrkdwn", text: "*site:* evil.example", verbatim: true },
    });
  });

  it("cuts no character and no entity in half", () => {
    expect(clip("abc\u{1F600}d", 5)).toBe("abc…");
    expect(clip("ab\u{1F600}cd", 5)).toBe("ab\u{1F600}…");
    expect(clipMrkdwn("a<b", 6)).toBe("a&lt;b");
    expect(clipMrkdwn("a<b", 5)).toBe("a…");
    expect(clipMrkdwn("a<bc", 6)).toBe("a&lt;…");
    expect(clipMrkdwn("abc\u{1F600}d", 5)).toBe("abc…");
  });
});

const expectedOf = (field: string, producers: string[]) => ({
  field,
  slot: `pay.${field}`,
  dtoName: "MoneyDto",
  description: "value: how much",
  producers,
});
const holdAsk = (fields: string[], producers = ["quote-action"]) => ({
  workflow: "refund-flow",
  node: "pay",
  fields,
  expected: fields.map((field) => expectedOf(field, producers)),
  expectedReply: "a plain value: <number>",
});

async function sent(input: unknown, options: Partial<SlackChannelOptions> = {}) {
  const slack = new FakeSlack();
  const api = slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z")));
  const channel = new SlackChannel({ api, channel: "C100", ...options });
  await channel.send({ pauseId: PAUSE, trail: [], input } as never);
  await channel.onPauseClosed({
    pauseId: PAUSE,
    externalRef: "C100:111.222",
    deliveryId: "d1",
    input,
    reason: "expired",
  } as never);
  const bodyOf = (method: string) => slack.callsTo(method)[0]?.body ?? {};
  const textOf = (body: Record<string, unknown>) =>
    (body.blocks as Section[])[1]?.text.text.split("\n");
  const [open, closed] = [bodyOf("chat.postMessage"), bodyOf("chat.update")];
  return { open: textOf(open), closed: textOf(closed), buttons: actionsOf(open) };
}

describe("the card of an ask for a missing input (HoldMissingInputTask)", () => {
  it("has one line per expected field, what it means first, says what the core reads as an answer, and has no Approve / Reject", async () => {
    const { open, closed, buttons } = await sent(holdAsk(["amount", "currency"], ["quote", "fx"]));
    const facts = [
      "*workflow:* refund-flow",
      "*node:* pay",
      "*amount:* value: how much (MoneyDto, slot pay.amount, from quote, fx)",
      "*currency:* value: how much (MoneyDto, slot pay.currency, from quote, fx)",
    ];
    expect(open).toStrictEqual([
      ...facts,
      "To answer, reply in this thread with a plain value: &lt;number&gt;",
    ]);
    expect(buttons).toStrictEqual([]);
    expect(closed).toStrictEqual(facts); // nobody is asked to answer a closed pause
  });

  it("names no producer when there is none", async () => {
    const { open } = await sent(holdAsk(["amount"], []));
    expect(open?.slice(2)).toStrictEqual([
      "*amount:* value: how much (MoneyDto, slot pay.amount)",
      "To answer, reply in this thread with a plain value: &lt;number&gt;",
    ]);
  });

  it("shows a missing field called as one of the card's own facts beside it, not in its place", async () => {
    const { open } = await sent(holdAsk(["node"], []));
    expect(open?.slice(1, 3)).toStrictEqual([
      "*node:* pay",
      "*node:* value: how much (MoneyDto, slot pay.node)",
    ]);
  });

  it("keeps the buttons an application gives it", async () => {
    const buttons = [{ actionId: "zero", label: "Use zero", decision: { amount: 0 } }];
    expect((await sent(holdAsk(["amount"]), { buttons })).buttons).toHaveLength(1);
  });

  it.each([
    ["no expected list", { ...holdAsk(["a"]), expected: undefined }],
    ["an empty one", { ...holdAsk(["a"]), expected: [] }],
    ["an expected entry of another shape", { ...holdAsk(["a"]), expected: [{ field: "a" }] }],
    ["an entry that is no object", { ...holdAsk(["a"]), expected: ["a"] }],
    [
      "producers that are no texts",
      { ...holdAsk(["a"]), expected: [{ ...expectedOf("a", []), producers: [1] }] },
    ],
    [
      "a field that says not what it means",
      { ...holdAsk(["a"]), expected: [{ ...expectedOf("a", []), description: 1 }] },
    ],
    ...["field", "slot", "dtoName"].map((key): [string, object] => [
      `a field whose ${key} is no text`,
      { ...holdAsk(["a"]), expected: [{ ...expectedOf("a", []), [key]: 1 }] },
    ]),
    [
      "one entry of another shape beside a right one",
      { ...holdAsk(["a"]), expected: [expectedOf("a", []), { field: "b" }] },
    ],
    ["no word on the reply", { ...holdAsk(["a"]), expectedReply: undefined }],
    ["no workflow", { ...holdAsk(["a"]), workflow: undefined }],
    ["no node", { ...holdAsk(["a"]), node: 1 }],
    ["one more key", { ...holdAsk(["a"]), amount: 10 }],
    ["no fields", { ...holdAsk(["a"]), fields: undefined }],
    ["no object", "a text"],
  ])("another ask keeps Approve / Reject and its own fields: %s", async (_name, input) => {
    const { open, buttons } = await sent(input);
    expect(buttons).toHaveLength(1);
    expect(open?.join("\n")).not.toContain("To answer");
  });
});
