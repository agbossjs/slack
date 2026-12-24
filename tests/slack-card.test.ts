import { PauseClosedReason } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { clip, escapeMrkdwn, momentOf } from "../src/blocks/mrkdwn.js";
import { pauseCard } from "../src/blocks/pause-card.js";
import { APPROVAL_BUTTONS } from "../src/blocks/slack-button.js";
import { refOf, refText } from "../src/channel/message-ref.js";
import { closedStatus, deadlineStatus, expiringStatus } from "../src/channel/notice-status.js";
import { SlackConfigError } from "../src/support/errors.js";
import { resolveSecret } from "../src/support/secret.js";

const PAUSE = "0123456789abcdef0123456789abcdef";
const buttons = APPROVAL_BUTTONS;

describe("mrkdwn helpers", () => {
  it("escapes the three characters Slack reads as markup, all of them, and nothing else", () => {
    expect(escapeMrkdwn("a&b<c>d &<> *x* _y_")).toBe("a&amp;b&lt;c&gt;d &amp;&lt;&gt; *x* _y_");
    expect(escapeMrkdwn("plain")).toBe("plain");
  });

  it("clips to the limit with an ellipsis inside it, and leaves what fits", () => {
    expect(clip("abcdef", 6)).toBe("abcdef");
    expect(clip("abcdefg", 6)).toBe("abcde…");
    expect(clip("", 3)).toBe("");
  });

  it("shows a moment in the reader's zone with the ISO text as fallback", () => {
    expect(momentOf(new Date("2026-01-05T09:00:00.999Z"))).toBe(
      "<!date^1767603600^{date_short_pretty} {time}|2026-01-05T09:00:00.999Z>",
    );
  });
});

describe("the default buttons", () => {
  it("are Approve and Reject, each with the decision the core's approval takes", () => {
    expect(APPROVAL_BUTTONS).toStrictEqual([
      {
        actionId: "agboss_approve",
        label: "Approve",
        style: "primary",
        decision: { approved: true },
      },
      {
        actionId: "agboss_reject",
        label: "Reject",
        style: "danger",
        decision: { approved: false },
      },
    ]);
  });
});

describe("pauseCard", () => {
  it("is a header, the fields, and the buttons that carry the pause id", () => {
    const card = pauseCard(
      { title: "Approval needed: refund", input: { amount: 10, note: "ok" } },
      { pauseId: PAUSE, buttons },
    );
    expect(card).toStrictEqual({
      text: "Approval needed: refund",
      blocks: [
        { type: "header", text: { type: "plain_text", text: "Approval needed: refund" } },
        {
          type: "section",
          text: { type: "mrkdwn", text: "*amount:* 10\n*note:* ok", verbatim: true },
        },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              action_id: "agboss_approve",
              text: { type: "plain_text", text: "Approve" },
              value: PAUSE,
              style: "primary",
            },
            {
              type: "button",
              action_id: "agboss_reject",
              text: { type: "plain_text", text: "Reject" },
              value: PAUSE,
              style: "danger",
            },
          ],
        },
      ],
    });
  });

  it("a button with no style has no style key; a card with no buttons has no actions block", () => {
    const plain = [{ actionId: "a", label: "Go", decision: 1 }];
    const open = pauseCard({ title: "t", input: {} }, { pauseId: PAUSE, buttons: plain });
    expect(open.blocks.at(-1)).toStrictEqual({
      type: "actions",
      elements: [
        { type: "button", action_id: "a", text: { type: "plain_text", text: "Go" }, value: PAUSE },
      ],
    });
    const final = pauseCard({ title: "t", input: {} }, { pauseId: PAUSE, buttons: [] });
    expect(final.blocks.map((block) => block.type)).toStrictEqual(["header", "section"]);
  });

  it("puts the status line in a context block between the fields and the buttons", () => {
    const card = pauseCard(
      { title: "t", input: { a: 1 } },
      { pauseId: PAUSE, buttons, status: "Due soon" },
    );
    expect(card.blocks.map((block) => block.type)).toStrictEqual([
      "header",
      "section",
      "context",
      "actions",
    ]);
    expect(card.blocks[2]).toStrictEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "Due soon" }],
    });
    const long = pauseCard(
      { title: "t", input: {} },
      { pauseId: PAUSE, buttons: [], status: "s".repeat(3000) },
    );
    const text = (long.blocks[2] as { elements: { text: string }[] }).elements[0]?.text ?? "";
    expect(text).toHaveLength(2900);
    expect(text.endsWith("…")).toBe(true);
  });

  it("clips the title to 150 characters in the header and the notification text", () => {
    const card = pauseCard({ title: "T".repeat(151), input: {} }, { pauseId: PAUSE, buttons: [] });
    expect(card.text).toHaveLength(150);
    expect((card.blocks[0] as { text: { text: string } }).text.text).toBe(card.text);
    expect(
      pauseCard({ title: "T".repeat(150), input: {} }, { pauseId: PAUSE, buttons: [] }).text,
    ).toHaveLength(150);
  });

  it("shows at most 10 fields, each value clipped to 300 characters, keys and values escaped", () => {
    const input = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${String(i)}`, i]));
    const fields = (c: ReturnType<typeof pauseCard>): string =>
      (c.blocks[1] as { text: { text: string } }).text.text;
    expect(
      fields(pauseCard({ title: "t", input }, { pauseId: PAUSE, buttons: [] })).split("\n"),
    ).toHaveLength(11); // the eleventh line says how many are not shown
    const clipped = fields(
      pauseCard(
        { title: "t", input: { a: "x".repeat(301), "<b>": "<&>" } },
        { pauseId: PAUSE, buttons: [] },
      ),
    );
    expect(clipped).toBe(`*a:* ${"x".repeat(299)}…\n*&lt;b&gt;:* &lt;&amp;&gt;`);
    const exact = fields(
      pauseCard({ title: "t", input: { a: "x".repeat(300) } }, { pauseId: PAUSE, buttons: [] }),
    );
    expect(exact).toBe(`*a:* ${"x".repeat(300)}`);
  });

  it("renders nested values as JSON, and an undefined one as nothing", () => {
    const body = (input: unknown): string =>
      (
        pauseCard({ title: "t", input }, { pauseId: PAUSE, buttons: [] }).blocks[1] as {
          text: { text: string };
        }
      ).text.text;
    expect(body({ a: { b: [1, "c"] }, u: undefined, n: null })).toBe(
      '*a:* {"b":[1,"c"]}\n*u:* \n*n:* null',
    );
  });

  it("shows an input that is not an object as one escaped line, and none for no input", () => {
    const body = (input: unknown): string =>
      (
        pauseCard({ title: "t", input }, { pauseId: PAUSE, buttons: [] }).blocks[1] as {
          text: { text: string };
        }
      ).text.text;
    expect(body("a < b")).toBe("a &lt; b");
    expect(body(42)).toBe("42");
    expect(body([1, 2])).toBe("[1,2]");
    expect(body("x".repeat(301))).toBe(`${"x".repeat(299)}…`);
    expect(body(undefined)).toBe(" ");
    expect(body(null)).toBe("null");
    expect(body({})).toBe(" ");
  });

  it("names the tool first, with its summary, escaped and clipped", () => {
    const body = (toolCall: { tool: string; summary?: string }): string =>
      (
        pauseCard({ title: "t", input: { a: 1 }, toolCall }, { pauseId: PAUSE, buttons: [] })
          .blocks[1] as {
          text: { text: string };
        }
      ).text.text;
    expect(body({ tool: "refund" })).toBe("Tool: refund\n*a:* 1");
    expect(body({ tool: "refund", summary: "Refund <10>" })).toBe(
      "Tool: refund — Refund &lt;10&gt;\n*a:* 1",
    );
    expect(body({ tool: "t", summary: "s".repeat(400) }).split("\n")[0]).toHaveLength(300);
  });

  it("mentions the assignees that are Slack user ids, and only those", () => {
    const body = (assignees: string[]): string =>
      (
        pauseCard({ title: "t", input: {}, assignees }, { pauseId: PAUSE, buttons: [] })
          .blocks[1] as {
          text: { text: string };
        }
      ).text.text;
    expect(body(["U0BOSS", "W0TEAM1", "boss", "U1", "U0BOSS>", "xU0BOSS", "#general"])).toBe(
      "For: <@U0BOSS> <@W0TEAM1>",
    );
    expect(body(["boss"])).toBe(" ");
    expect(body([])).toBe(" ");
  });
});

describe("the groups a card is for", () => {
  const people = (view: Partial<Parameters<typeof pauseCard>[0]>): string =>
    (
      pauseCard({ title: "t", input: {}, ...view }, { pauseId: PAUSE, buttons: [] }).blocks[1] as {
        text: { text: string };
      }
    ).text.text;

  it("are named as Slack shows them, before the persons; an id of neither kind is left out", () => {
    const assigneeGroups = ["C0ROOM", "G0ROOM", "S0GROUP", "finance", "C0ROOM>", "xS0GROUP"];
    expect(people({ assigneeGroups, assignees: ["U0BOSS"] })).toBe(
      "For: <#C0ROOM> <#G0ROOM> <!subteam^S0GROUP> <@U0BOSS>",
    );
    expect(people({ assigneeGroups: ["finance"] })).toBe(" ");
  });
});

describe("message refs", () => {
  it("round-trips <channelId>:<messageTs>", () => {
    expect(refText({ channel: "C100", ts: "111.222" })).toBe("C100:111.222");
    expect(refOf("C100:111.222")).toStrictEqual({ channel: "C100", ts: "111.222" });
  });

  it("refuses text that is not a ref", () => {
    for (const bad of ["", "C100", ":111.222", "C100:", ":"]) expect(refOf(bad)).toBeUndefined();
    expect(refOf("a:b:c")).toStrictEqual({ channel: "a", ts: "b:c" });
  });
});

describe("notice status lines", () => {
  it("says why a pause closed, and by whom when it was answered by a Slack user", () => {
    expect(closedStatus(PauseClosedReason.Answered, { id: "U0APPR" })).toBe(
      "Answered by <@U0APPR>",
    );
    expect(closedStatus(PauseClosedReason.Answered, { id: "svc-bot" })).toBe("Answered");
    for (const id of ["xU0APPR", "U0APPR ", "U0APPR\n", "u0appr", "U1"])
      expect(closedStatus(PauseClosedReason.Answered, { id })).toBe("Answered");
    expect(closedStatus(PauseClosedReason.Answered, undefined)).toBe("Answered");
    expect(closedStatus(PauseClosedReason.Expired, { id: "U0APPR" })).toBe(
      "Expired without an answer",
    );
    expect(closedStatus(PauseClosedReason.Cancelled, undefined)).toBe("Cancelled");
    expect(closedStatus(PauseClosedReason.Withdrawn, undefined)).toBe("Withdrawn");
    expect(closedStatus(PauseClosedReason.TreeEnded, undefined)).toBe("Closed: the workflow ended");
    expect(closedStatus(PauseClosedReason.Reassigned, undefined)).toBe(
      "Reassigned: a newer card replaces this one",
    );
  });

  it("shows a changed deadline, no deadline, and an expiring one", () => {
    const at = new Date("2026-01-05T09:00:00.000Z");
    expect(deadlineStatus(at)).toBe(`Due ${momentOf(at)}`);
    expect(deadlineStatus(undefined)).toBe("No deadline now");
    expect(expiringStatus(at)).toBe(`Expiring ${momentOf(at)}`);
  });
});

describe("resolveSecret", () => {
  it("returns a secret given as text or read from a function, sync or async", async () => {
    expect(await resolveSecret("s", "x")).toBe("s");
    expect(await resolveSecret(() => "t", "x")).toBe("t");
    expect(await resolveSecret(() => Promise.resolve("u"), "x")).toBe("u");
  });

  it("fails closed on a source that gives no text at all", async () => {
    const nothing: () => string = () => JSON.parse("null") as string;
    await expect(resolveSecret(nothing, "x")).rejects.toBeInstanceOf(SlackConfigError);
  });

  it("fails closed on an empty secret, naming the setting and never a value", async () => {
    for (const source of ["", () => "", () => Promise.resolve("")]) {
      const failure = await resolveSecret(source, "the thing").catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(SlackConfigError);
      expect((failure as SlackConfigError).setting).toBe("the thing");
      expect((failure as Error).message).toBe("@agboss/slack: the thing is missing or empty");
    }
  });
});
