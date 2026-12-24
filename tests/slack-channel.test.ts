import { PauseClosedReason } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { SlackChannel, type SlackLogger } from "../src/index.js";
import { PAUSE, OTHER_PAUSE } from "./support/fake-app.js";
import { BOT_TOKEN, FakeSlack, actionsOf } from "./support/fake-slack.js";

let slack: FakeSlack;
let channel: SlackChannel;
let warned: string[];
let debugged: string[];

const ASK = {
  pauseId: PAUSE,
  input: { amount: 10, note: "<!channel> *refund*" },
  trail: [],
  toolCall: { callId: "c1", tool: "refund", summary: "Refund 10" },
  assignees: ["U0BOSS", "not-a-user"],
};

beforeEach(() => {
  slack = new FakeSlack();
  warned = [];
  debugged = [];
  const logger: SlackLogger = {
    warn: (code) => warned.push(code),
    error: () => undefined,
    debug: (code) => debugged.push(code),
  };
  channel = new SlackChannel({
    api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
    channel: "C100",
    logger,
  });
});

/** A notice as the core tells it: with the externalRef `send` returned. */
const notice = (deliveryId: string, pauseId = PAUSE) => ({
  pauseId,
  deliveryId,
  externalRef: "C100:111.222",
  input: { amount: 10 },
});

/** A notice of a pause whose `send` returned no ref: the event carries none. */
const refless = (deliveryId: string) => ({
  pauseId: PAUSE,
  deliveryId,
  input: { amount: 10 },
});

/** A second pod of the channel: the same Slack, none of the first one's memory. */
const anotherPod = (options: { logger?: SlackLogger } = {}): SlackChannel =>
  new SlackChannel({
    api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
    channel: "C100",
    ...options,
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
      assigneeGroups: ["C0ROOM"],
    };
    await channel.onPauseReassigned(event as never);
    await channel.onPauseReassigned(event as never);
    expect(slack.callsTo("chat.update")).toHaveLength(1);
    expect(JSON.stringify(slack.callsTo("chat.update")[0]?.body)).toContain(
      "For: <#C0ROOM> <@U0NEW>",
    );
  });

  it("says what its listeners verify: membership, and any workspace or the one it serves", () => {
    expect(channel.verifies).toStrictEqual({ groups: true, orgs: true });
    const api = slack.api(new VirtualClock());
    const acme = new SlackChannel({ api, channel: "C100", teamId: "T_ACME" });
    expect(acme.verifies).toStrictEqual({ groups: true, orgId: "T_ACME" });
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

  it("another pod, with none of the sender's memory, edits the card the event's externalRef names", async () => {
    await anotherPod().onPauseClosed({
      ...notice("p1"),
      reason: PauseClosedReason.Answered,
      closedAt: new Date(),
    } as never);
    expect(slack.callsTo("chat.update")[0]?.body).toMatchObject({ channel: "C100", ts: "111.222" });
  });

  it("edits the card the event names, whichever card this pod sent for the pause", async () => {
    await channel.onPauseClosed({
      ...notice("p2"),
      externalRef: "C200:5.5",
      reason: PauseClosedReason.Answered,
      closedAt: new Date(),
    } as never);
    expect(slack.callsTo("chat.update")[0]?.body).toMatchObject({ channel: "C200", ts: "5.5" });
  });

  it.each([
    ["a notice with no externalRef", refless("u1")],
    ["a notice whose externalRef is not a card", { ...refless("u2"), externalRef: "nope" }],
    ["a notice whose externalRef has no message", { ...refless("u3"), externalRef: "C100:" }],
  ])("%s edits nothing, guesses no card and says so at debug level", async (_name, event) => {
    await channel.onPauseClosed({
      ...event,
      reason: PauseClosedReason.Answered,
      closedAt: new Date(),
    } as never);
    await anotherPod({
      logger: {
        warn: (code) => warned.push(code),
        error: () => undefined,
        debug: (code) => debugged.push(code),
      },
    }).onPauseExpiring({
      ...event,
      expiresAt: new Date(),
    } as never);
    expect(slack.callsTo("chat.update")).toStrictEqual([]);
    expect(debugged).toStrictEqual(["slack.notice-without-card", "slack.notice-without-card"]);
    expect(warned).toStrictEqual([]);
  });

  it("a notice without a card does not use up its deliveryId: the redelivery with the ref edits", async () => {
    await channel.onPauseClosed({
      ...refless("same"),
      reason: PauseClosedReason.Answered,
      closedAt: new Date(),
    } as never);
    await channel.onPauseClosed({
      ...notice("same"),
      reason: PauseClosedReason.Answered,
      closedAt: new Date(),
    } as never);
    expect(slack.callsTo("chat.update")).toHaveLength(1);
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
    });
    await taskChannel.send({ pauseId: PAUSE, input: { a: 1 }, trail: [] } as never);
    expect(sentBody(task).text).toBe("A task is waiting for your answer");
    const seen: unknown[] = [];
    const custom = new FakeSlack();
    const customChannel = new SlackChannel({
      api: custom.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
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

  it("a reassignment without an externalRef edits nothing", async () => {
    await channel.onPauseReassigned({
      ...refless("g2"),
      previousTarget: "a",
      previousChannel: "b",
      channel: "c",
    } as never);
    expect(slack.callsTo("chat.update")).toStrictEqual([]);
    expect(debugged).toStrictEqual(["slack.notice-without-card"]);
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

  it("when this pod did not send the old card nothing is edited, the send still succeeds, and the old pause's own notice edits it", async () => {
    const outcome = await channel.send({ ...ASK, replaces: { pauseId: OTHER_PAUSE } } as never);
    expect(outcome).toMatchObject({ kind: "await-reply" });
    expect(slack.callsTo("chat.update")).toStrictEqual([]);
    expect(debugged).toStrictEqual(["slack.replace-without-card"]);
    expect(warned).toStrictEqual([]);
    await channel.onPauseClosed({
      ...notice("old", OTHER_PAUSE),
      externalRef: "C100:333.444",
      reason: PauseClosedReason.Reassigned,
      closedAt: new Date(),
    } as never);
    expect(slack.callsTo("chat.update")[0]?.body).toMatchObject({ channel: "C100", ts: "333.444" });
  });
});

describe("what a channel remembers", () => {
  function remembering(memory: number): SlackChannel {
    return new SlackChannel({
      api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
      memory,
      logger: {
        warn: (code) => warned.push(code),
        error: () => undefined,
        debug: (code) => debugged.push(code),
      },
    });
  }
  const replacing = (pod: SlackChannel, pauseId: string) =>
    pod.send({ ...ASK, pauseId: "new", replaces: { pauseId } } as never);

  it("keeps the newest `memory` sent cards", async () => {
    const small = remembering(2);
    for (const id of ["p1", "p2", "p3"]) {
      slack.nextTs = `${id}.1`;
      await small.send({ ...ASK, pauseId: id } as never);
    }
    await replacing(small, "p2");
    await replacing(small, "p3");
    expect(slack.callsTo("chat.update").map((call) => call.body.ts)).toStrictEqual([
      "p2.1",
      "p3.1",
    ]);
    expect(debugged).toStrictEqual([]);
  });

  it("forgets the oldest card once `memory` is exceeded", async () => {
    const small = remembering(2);
    for (const id of ["p1", "p2", "p3"]) await small.send({ ...ASK, pauseId: id } as never);
    await replacing(small, "p1");
    expect(slack.callsTo("chat.update")).toStrictEqual([]);
    expect(debugged).toStrictEqual(["slack.replace-without-card"]);
  });

  it("keeps exactly `memory` cards without evicting any", async () => {
    const small = remembering(2);
    for (const id of ["p1", "p2"]) await small.send({ ...ASK, pauseId: id } as never);
    await replacing(small, "p1");
    expect(slack.callsTo("chat.update")).toHaveLength(1);
    expect(debugged).toStrictEqual([]);
  });

  it("remembers by default far more than a handful", async () => {
    const big = new SlackChannel({
      api: slack.api(new VirtualClock(new Date("2026-01-05T09:00:00.000Z"))),
      channel: "C100",
    });
    for (let i = 0; i < 50; i += 1) await big.send({ ...ASK, pauseId: `p${String(i)}` } as never);
    await replacing(big, "p0");
    expect(slack.callsTo("chat.update")).toHaveLength(1);
  });

  it("bounds the notices it has applied too: an old deliveryId is applied again once forgotten", async () => {
    const small = remembering(1);
    const closed = (deliveryId: string) =>
      ({
        ...notice(deliveryId),
        reason: PauseClosedReason.Answered,
        closedAt: new Date(),
      }) as never;
    await small.onPauseClosed(closed("a"));
    await small.onPauseClosed(closed("a"));
    expect(slack.callsTo("chat.update")).toHaveLength(1);
    await small.onPauseClosed(closed("b"));
    await small.onPauseClosed(closed("a"));
    expect(slack.callsTo("chat.update")).toHaveLength(3);
  });
});
