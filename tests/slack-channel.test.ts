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
