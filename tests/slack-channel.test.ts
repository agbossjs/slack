import { PauseClosedReason } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { SlackChannel, locatorOfApp, type SlackLogger } from "../src/index.js";
import { FakeApp, PAUSE, OTHER_PAUSE } from "./support/fake-app.js";
import { BOT_TOKEN, FakeSlack, actionsOf } from "./support/fake-slack.js";

let slack: FakeSlack;
let app: FakeApp;
let channel: SlackChannel;
let warned: string[];

const ASK = {
  pauseId: PAUSE,
  input: { amount: 10, note: "<!channel> *refund*" },
  trail: [],
  toolCall: { callId: "c1", tool: "refund", summary: "Refund 10" },
  assignees: ["U0BOSS", "not-a-user"],
};

beforeEach(() => {
  slack = new FakeSlack();
  app = new FakeApp();
  warned = [];
  const logger: SlackLogger = { warn: (code) => warned.push(code) };
  channel = new SlackChannel({
    api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
    channel: "C100",
    locate: locatorOfApp(() => app),
    logger,
  });
});

const notice = (deliveryId: string, pauseId = PAUSE) => ({
  pauseId,
  deliveryId,
  input: { amount: 10 },
});

describe("send", () => {
  it("posts a Block Kit card with the buttons, and the externalRef is <channelId>:<messageTs>", async () => {
    const outcome = await channel.send(ASK as never);
    expect(outcome).toMatchObject({ kind: "await-reply", externalRef: "C100:111.222" });
    const body = slack.calls[0]?.body as {
      channel: string;
      blocks: { type: string; elements?: { action_id: string; value: string }[] }[];
    };
    expect(body.channel).toBe("C100");
    const actions = body.blocks.find((block) => block.type === "actions");
    expect(actions?.elements?.map((one) => [one.action_id, one.value])).toStrictEqual([
      ["agboss_approve", PAUSE],
      ["agboss_reject", PAUSE],
    ]);
  });

  it("escapes mentions and markup in what the pause asks, and mentions only Slack user ids", async () => {
    await channel.send(ASK as never);
    const text = JSON.stringify(slack.calls[0]?.body);
    expect(text).toContain("&lt;!channel&gt;");
    expect(text).not.toContain("<!channel>");
    expect(text).toContain("<@U0BOSS>");
    expect(text).not.toContain("not-a-user");
  });

  it("sends one card per pause when the core retries a send", async () => {
    await channel.send(ASK as never);
    await channel.send(ASK as never);
    expect(slack.callsTo("chat.postMessage")).toHaveLength(1);
  });

  it("takes the old card's buttons off when the send replaces a pause", async () => {
    await channel.send({ ...ASK, pauseId: OTHER_PAUSE } as never);
    slack.nextTs = "333.444";
    const outcome = await channel.send({ ...ASK, replaces: { pauseId: OTHER_PAUSE } } as never);
    expect(outcome).toMatchObject({ externalRef: "C100:333.444" });
    const [update] = slack.callsTo("chat.update");
    expect(update?.body).toMatchObject({ channel: "C100", ts: "111.222" });
    expect(actionsOf(update?.body ?? {})).toStrictEqual([]);
  });

  it("still waits for the reply when the old card cannot be updated", async () => {
    slack.scripted.set("chat.update", [
      { status: 200, body: { ok: false, error: "message_not_found" } },
    ]);
    await channel.send({ ...ASK, pauseId: OTHER_PAUSE } as never);
    slack.nextTs = "333.444";
    const outcome = await channel.send({ ...ASK, replaces: { pauseId: OTHER_PAUSE } } as never);
    expect(outcome).toMatchObject({ kind: "await-reply" });
    expect(warned).toContain("slack.replace-failed");
  });

  it("never lets a token reach a failed send's message", async () => {
    slack.scripted.set("chat.postMessage", [
      { status: 200, body: { ok: false, error: "not_in_channel" } },
    ]);
    const failure = await channel.send(ASK as never).then(
      () => "",
      (e: unknown) => (e instanceof Error ? e.message : ""),
    );
    expect(failure).toContain("not_in_channel");
    expect(failure).not.toContain(BOT_TOKEN);
  });
});

describe("lifecycle notices", () => {
  beforeEach(async () => {
    await channel.send(ASK as never);
  });

  it("onPauseClosed replaces the buttons with the final status, once per deliveryId", async () => {
    const closed = {
      ...notice("d1"),
      reason: PauseClosedReason.Answered,
      closedAt: new Date(),
      actor: { id: "U0APPR" },
    };
    await channel.onPauseClosed(closed as never);
    await channel.onPauseClosed(closed as never);
    const updates = slack.callsTo("chat.update");
    expect(updates).toHaveLength(1);
    expect(actionsOf(updates[0]?.body ?? {})).toStrictEqual([]);
    expect(JSON.stringify(updates[0]?.body)).toContain("Answered by <@U0APPR>");
    await channel.onPauseClosed({ ...closed, deliveryId: "d2" } as never);
    expect(slack.callsTo("chat.update")).toHaveLength(2);
  });

  it.each([
    [PauseClosedReason.Expired, "Expired"],
    [PauseClosedReason.Cancelled, "Cancelled"],
    [PauseClosedReason.Reassigned, "Reassigned"],
    [PauseClosedReason.Withdrawn, "Withdrawn"],
    [PauseClosedReason.TreeEnded, "workflow ended"],
  ])("onPauseClosed(%s) shows the final status and no actions", async (reason, shown) => {
    await channel.onPauseClosed({
      ...notice(`r-${reason}`),
      reason,
      closedAt: new Date(),
    } as never);
    const body = slack.callsTo("chat.update")[0]?.body ?? {};
    expect(JSON.stringify(body)).toContain(shown);
    expect(actionsOf(body)).toStrictEqual([]);
  });

  it("an extended or expiring pause keeps its buttons: it can still be answered", async () => {
    await channel.onPauseTimeoutChanged({
      ...notice("t1"),
      expiresAt: new Date("2026-02-01T00:00:00Z"),
    } as never);
    await channel.onPauseExpiring({
      ...notice("e1"),
      expiresAt: new Date("2026-02-01T00:00:00Z"),
    } as never);
    for (const update of slack.callsTo("chat.update"))
      expect(actionsOf(update.body)).toHaveLength(1);
    expect(JSON.stringify(slack.callsTo("chat.update")[0]?.body)).toContain("Due");
    expect(JSON.stringify(slack.callsTo("chat.update")[1]?.body)).toContain("Expiring");
    await channel.onPauseTimeoutChanged({ ...notice("t2"), expiresAt: undefined } as never);
    expect(JSON.stringify(slack.callsTo("chat.update")[2]?.body)).toContain("No deadline");
  });

  it("onPauseReassigned in place edits the message the event names, once", async () => {
    const event = {
      ...notice("g1"),
      externalRef: "C100:111.222",
      previousTarget: "a",
      previousChannel: "b",
      channel: "c",
      assignees: ["U0NEW"],
    };
    await channel.onPauseReassigned(event as never);
    await channel.onPauseReassigned(event as never);
    expect(slack.callsTo("chat.update")).toHaveLength(1);
    expect(JSON.stringify(slack.callsTo("chat.update")[0]?.body)).toContain("<@U0NEW>");
  });

  it("onPauseAnswerNotTaken and onPauseJoinFailed end the card", async () => {
    await channel.onPauseAnswerNotTaken({
      ...notice("n1"),
      reason: PauseClosedReason.Cancelled,
      at: new Date(),
      answer: {},
    } as never);
    await channel.onPauseJoinFailed({
      ...notice("j1"),
      launch: "l",
      errorCode: "step.failed",
      at: new Date(),
    } as never);
    const updates = slack.callsTo("chat.update");
    expect(JSON.stringify(updates[0]?.body)).toContain("not taken");
    expect(JSON.stringify(updates[1]?.body)).toContain("step.failed");
    for (const update of updates) expect(actionsOf(update.body)).toStrictEqual([]);
  });

  it("a failed edit is not counted as delivered: its redelivery edits again", async () => {
    slack.scripted.set("chat.update", [{ status: 200, body: { ok: false, error: "ratelimited" } }]);
    const closed = { ...notice("d9"), reason: PauseClosedReason.Expired, closedAt: new Date() };
    await expect(channel.onPauseClosed(closed as never)).rejects.toMatchObject({
      code: "ratelimited",
    });
    await channel.onPauseClosed(closed as never);
    expect(slack.callsTo("chat.update")).toHaveLength(2);
  });

  it("finds the message by the pause's externalRef when another pod posted it", async () => {
    const other = new SlackChannel({
      api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
      locate: locatorOfApp(() => app),
    });
    await other.onPauseClosed({
      ...notice("p1"),
      reason: PauseClosedReason.Answered,
      closedAt: new Date(),
    } as never);
    expect(slack.callsTo("chat.update")[0]?.body).toMatchObject({ channel: "C100", ts: "111.222" });
    expect(app.queries.at(-1)).toMatchObject({
      allTenants: true,
      pauseId: PAUSE,
      includePauseIds: true,
    });
  });

  it("raises when the pause's message is unknown, so the core redelivers", async () => {
    const other = new SlackChannel({
      api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
      locate: () => Promise.resolve(undefined),
    });
    await expect(
      other.onPauseClosed({
        ...notice("u1"),
        reason: PauseClosedReason.Answered,
        closedAt: new Date(),
      } as never),
    ).rejects.toThrow(/Slack message is unknown/);
  });
});

const sentBody = (
  slack: FakeSlack,
): {
  text: string;
  blocks: { type: string; text?: { text: string }; elements?: { text?: string }[] }[];
} => slack.calls[0]?.body as never;

describe("the card of a send", () => {
  it("is titled by the tool, or says a task is waiting, or by the project's own title", async () => {
    await channel.send({
      pauseId: PAUSE,
      input: { a: 1 },
      trail: [],
      toolCall: { callId: "c", tool: "refund" },
    } as never);
    expect(sentBody(slack).text).toBe("Approval needed: refund");
    const task = new FakeSlack();
    const taskChannel = new SlackChannel({
      api: task.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
      locate: () => Promise.resolve(undefined),
    });
    await taskChannel.send({ pauseId: PAUSE, input: { a: 1 }, trail: [] } as never);
    expect(sentBody(task).text).toBe("A task is waiting for your answer");
    const seen: unknown[] = [];
    const custom = new FakeSlack();
    const customChannel = new SlackChannel({
      api: custom.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
      locate: () => Promise.resolve(undefined),
      title: (context) => {
        seen.push(context);
        return "Mine";
      },
    });
    const ask = { pauseId: PAUSE, input: { a: 1 }, trail: [], assignees: ["U0BOSS"] };
    await customChannel.send(ask as never);
    expect(sentBody(custom).text).toBe("Mine");
    expect(seen).toMatchObject([{ input: { a: 1 }, assignees: ["U0BOSS"] }]);
    expect(seen[0]).not.toHaveProperty("title");
  });

  it("goes to the channel the options name, or the one a function picks from the ask", async () => {
    const picks: unknown[] = [];
    const fn = new SlackChannel({
      api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: (ask) => {
        picks.push(ask.assignees);
        return "C_PICKED";
      },
      locate: () => Promise.resolve(undefined),
    });
    await fn.send({ ...ASK } as never);
    expect(slack.calls[0]?.body.channel).toBe("C_PICKED");
    expect(picks).toStrictEqual([["U0BOSS", "not-a-user"]]);
  });

  it("has no status line when first sent", async () => {
    await channel.send(ASK as never);
    expect(sentBody(slack).blocks.map((block) => block.type)).toStrictEqual([
      "header",
      "section",
      "actions",
    ]);
  });

  it("uses the buttons of the options", async () => {
    const own = new SlackChannel({
      api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
      locate: () => Promise.resolve(undefined),
      buttons: [{ actionId: "ship", label: "Ship it", decision: { ok: true } }],
    });
    await own.send(ASK as never);
    expect(JSON.stringify(slack.calls[0]?.body)).toContain('"action_id":"ship"');
    expect(JSON.stringify(slack.calls[0]?.body)).not.toContain("agboss_approve");
  });
});

describe("notice cards", () => {
  beforeEach(async () => {
    await channel.send(ASK as never);
  });

  const update = (index: number) =>
    slack.callsTo("chat.update")[index]?.body as {
      text: string;
      blocks: {
        type: string;
        text?: { text: string };
        elements?: { text?: string; value?: string }[];
      }[];
    };

  it("an in-place reassignment keeps the buttons with the pause id, the new assignees and the tool", async () => {
    await channel.onPauseReassigned({
      ...notice("g1"),
      toolCall: { callId: "c1", tool: "refund" },
      externalRef: "C100:111.222",
      previousTarget: "a",
      previousChannel: "b",
      channel: "c",
      assignees: ["U0NEW"],
    } as never);
    const body = update(0);
    expect(body.blocks.map((block) => block.type)).toStrictEqual([
      "header",
      "section",
      "context",
      "actions",
    ]);
    expect(body.blocks[1]?.text?.text).toContain("Tool: refund");
    expect(body.blocks[1]?.text?.text).toContain("For: <@U0NEW>");
    expect(body.blocks[2]?.elements?.[0]?.text).toBe("Reassigned");
    expect(body.blocks[3]?.elements?.map((one) => one.value)).toStrictEqual([PAUSE, PAUSE]);
    expect(body.text).toBe("Approval needed: refund");
  });

  it("a reassignment without an externalRef finds the message through the locator", async () => {
    await channel.onPauseReassigned({
      ...notice("g2"),
      previousTarget: "a",
      previousChannel: "b",
      channel: "c",
    } as never);
    expect(slack.callsTo("chat.update")[0]?.body).toMatchObject({ channel: "C100", ts: "111.222" });
    expect(JSON.stringify(update(0))).not.toContain("For:");
  });

  it("a reassignment's externalRef is used before anything is looked up", async () => {
    const asked: string[] = [];
    const other = new SlackChannel({
      api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
      locate: (id) => {
        asked.push(id);
        return Promise.resolve(undefined);
      },
    });
    await other.onPauseReassigned({
      ...notice("g3"),
      externalRef: "C200:5.5",
      previousTarget: "a",
      previousChannel: "b",
      channel: "c",
    } as never);
    expect(slack.callsTo("chat.update")[0]?.body).toMatchObject({ channel: "C200", ts: "5.5" });
    expect(asked).toStrictEqual([]);
  });

  it("a closed card carries the tool and its final status, with no buttons", async () => {
    await channel.onPauseClosed({
      ...notice("c1"),
      toolCall: { callId: "c1", tool: "refund", summary: "Refund 10" },
      reason: PauseClosedReason.Expired,
      closedAt: new Date(),
    } as never);
    const body = update(0);
    expect(body.blocks.map((block) => block.type)).toStrictEqual(["header", "section", "context"]);
    expect(body.blocks[1]?.text?.text).toBe("Tool: refund — Refund 10\n*amount:* 10");
    expect(body.blocks[2]?.elements?.[0]?.text).toBe("Expired without an answer");
  });

  it("a notice without a tool call names none", async () => {
    await channel.onPauseClosed({
      ...notice("c2"),
      reason: PauseClosedReason.Answered,
      closedAt: new Date(),
    } as never);
    expect(update(0).blocks[1]?.text?.text).toBe("*amount:* 10");
    expect(update(0).text).toBe("A task is waiting for your answer");
  });

  it("the answer-not-taken and join-failed cards say so with the exact line", async () => {
    await channel.onPauseAnswerNotTaken({
      ...notice("n1"),
      reason: PauseClosedReason.Cancelled,
      at: new Date(),
      answer: {},
    } as never);
    await channel.onPauseJoinFailed({
      ...notice("j1"),
      launch: "l",
      errorCode: "step.failed",
      at: new Date(),
    } as never);
    expect(update(0).blocks[2]?.elements?.[0]?.text).toBe("Answer not taken: the run ended first");
    expect(update(1).blocks[2]?.elements?.[0]?.text).toBe(
      "The step failed (step.failed); its error path is running",
    );
  });
});

describe("replacing a card", () => {
  const ASK2 = { ...ASK, pauseId: OTHER_PAUSE, assignees: undefined };

  it("the old card keeps what it asked, says it was replaced, and has no buttons", async () => {
    await channel.send(ASK2 as never);
    slack.nextTs = "333.444";
    await channel.send({ ...ASK, replaces: { pauseId: OTHER_PAUSE } } as never);
    const body = slack.callsTo("chat.update")[0]?.body as {
      blocks: { type: string; text?: { text: string }; elements?: { text: string }[] }[];
    };
    expect(body.blocks.map((block) => block.type)).toStrictEqual(["header", "section", "context"]);
    expect(body.blocks[1]?.text?.text).toContain("*amount:* 10");
    expect(body.blocks[2]?.elements?.[0]?.text).toBe("Reassigned: a newer card replaces this one");
  });

  it("when the old card cannot be found nothing is edited and the send still succeeds", async () => {
    const lost = new SlackChannel({
      api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
      locate: () => Promise.resolve(undefined),
      logger: { warn: (code) => warned.push(code) },
    });
    const outcome = await lost.send({ ...ASK, replaces: { pauseId: OTHER_PAUSE } } as never);
    expect(outcome).toMatchObject({ kind: "await-reply" });
    expect(slack.callsTo("chat.update")).toStrictEqual([]);
    expect(warned).toStrictEqual([]);
  });

  it("finds an old card another pod posted through the locator", async () => {
    const other = new FakeApp();
    const pod = new SlackChannel({
      api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
      locate: locatorOfApp(() => other),
    });
    await pod.send({ ...ASK, pauseId: OTHER_PAUSE, replaces: { pauseId: PAUSE } } as never);
    expect(slack.callsTo("chat.update")[0]?.body).toMatchObject({ channel: "C100", ts: "111.222" });
  });
});

describe("what a channel remembers", () => {
  function remembering(memory: number, asked: string[]): SlackChannel {
    return new SlackChannel({
      api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
      memory,
      locate: (id) => {
        asked.push(id);
        return Promise.resolve({ channel: "C100", ts: "9.9" });
      },
    });
  }
  const closed = (id: string, pauseId: string) =>
    ({
      pauseId,
      deliveryId: id,
      input: {},
      reason: PauseClosedReason.Answered,
      closedAt: new Date(),
    }) as never;

  it("keeps the newest `memory` messages and asks the locator for older ones", async () => {
    const asked: string[] = [];
    const small = remembering(2, asked);
    for (const id of ["p1", "p2", "p3"]) await small.send({ ...ASK, pauseId: id } as never);
    await small.onPauseClosed(closed("d-p2", "p2"));
    await small.onPauseClosed(closed("d-p3", "p3"));
    expect(asked).toStrictEqual([]);
    await small.onPauseClosed(closed("d-p1", "p1"));
    expect(asked).toStrictEqual(["p1"]);
  });

  it("keeps exactly `memory` messages without evicting any", async () => {
    const asked: string[] = [];
    const small = remembering(2, asked);
    for (const id of ["p1", "p2"]) await small.send({ ...ASK, pauseId: id } as never);
    await small.onPauseClosed(closed("d1", "p1"));
    await small.onPauseClosed(closed("d2", "p2"));
    expect(asked).toStrictEqual([]);
  });

  it("remembers by default far more than a handful", async () => {
    const asked: string[] = [];
    const big = remembering(2048, asked);
    for (let i = 0; i < 50; i += 1) await big.send({ ...ASK, pauseId: `p${String(i)}` } as never);
    await big.onPauseClosed(closed("dd", "p0"));
    expect(asked).toStrictEqual([]);
  });
});

describe("locatorOfApp", () => {
  const listing = (items: { pauseId?: string; externalRef?: string }[]) => {
    const queries: unknown[] = [];
    const app = {
      resume: () => Promise.resolve({}),
      listPauses: (query: unknown) => {
        queries.push(query);
        return Promise.resolve({ items });
      },
    };
    return { app, queries };
  };

  it("asks for the pause by id, in every tenant and every state, and parses its externalRef", async () => {
    const { app, queries } = listing([
      { pauseId: "other", externalRef: "C9:9.9" },
      { pauseId: PAUSE, externalRef: "C100:1.5" },
    ]);
    expect(await locatorOfApp(() => app as never)(PAUSE)).toStrictEqual({
      channel: "C100",
      ts: "1.5",
    });
    expect(queries).toStrictEqual([
      {
        allTenants: true,
        pauseId: PAUSE,
        includePauseIds: true,
        status: ["pending", "resolved", "taken", "cancelled"],
      },
    ]);
  });

  it("finds nothing for a pause that is absent, has no externalRef, or whose ref is not one", async () => {
    expect(await locatorOfApp(() => listing([]).app as never)(PAUSE)).toBeUndefined();
    expect(
      await locatorOfApp(() => listing([{ pauseId: "other", externalRef: "C1:1.1" }]).app as never)(
        PAUSE,
      ),
    ).toBeUndefined();
    expect(
      await locatorOfApp(() => listing([{ pauseId: PAUSE }]).app as never)(PAUSE),
    ).toBeUndefined();
    expect(
      await locatorOfApp(() => listing([{ pauseId: PAUSE, externalRef: "nope" }]).app as never)(
        PAUSE,
      ),
    ).toBeUndefined();
  });
});
