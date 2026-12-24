/**
 * The channel, the webhook and the core together, with nothing faked but Slack: the hold policy asks for a missing input
 * through the real channel, a person's reply in the card's thread answers it, and a worker pays the order. The application
 * masks phones, which a Slack message's `ts` reads like.
 */
import { Channel, HoldMissingInputTask, PauseStatus } from "@agboss/core";
import { findChannelPauses } from "@agboss/core/channel-transport";
import { testWith, VirtualClock, type TestApp } from "@agboss/core/testing";
import { days, seconds } from "@agboss/core/units";
import { beforeEach, describe, expect } from "vitest";
import { SlackChannel, slackWebhookListener } from "../src/index.js";
import { askApplication, askedApp, sqliteFilePerTest, world } from "./support/ask-application.js";
import { FakeSlack, actionsOf } from "./support/fake-slack.js";
import {
  SIGNING_SECRET,
  clickPayload,
  formOf,
  replyEvent,
  signedRequest,
} from "./support/signed.js";

const CARD = { channel: "C0123456789", ts: "1767603600.123456" };
const ORDER = { orderId: "o-1", amount: 7 };
const SUPPLY = { actionId: "supply", label: "Supply", decision: { order: ORDER } };
const slack = new FakeSlack();
slack.nextTs = CARD.ts;
const api = slack.api(new VirtualClock());

@Channel({
  name: "missing-input-slack",
  description: "Asks for a missing node input in Slack",
  target: HoldMissingInputTask,
  ttl: days(1),
})
class MissingInputSlack extends SlackChannel<HoldMissingInputTask> {
  constructor() {
    super({ api, channel: CARD.channel, buttons: [SUPPLY] });
  }
}

sqliteFilePerTest();
const test = testWith(askApplication(MissingInputSlack));
beforeEach(() => {
  slack.calls.length = 0;
});

/** The asking application, its webhook, and the ways a person answers the card. */
async function asked(app: TestApp, recoverApp: () => Promise<TestApp>, clock: { now(): Date }) {
  const { restarted, askStatus } = await askedApp(app, recoverApp);
  const listener = slackWebhookListener(restarted, {
    api,
    signingSecret: SIGNING_SECRET,
    channelName: "missing-input-slack",
    buttons: [SUPPLY],
  });
  const { items } = await findChannelPauses(restarted, { channel: "missing-input-slack" });
  const { pauseId = "", externalRef } = items[0] ?? {};
  const post = async (body: string, type?: string) => {
    const at = Math.floor(clock.now().getTime() / 1000);
    return (await listener.handle(signedRequest(body, at, type))).status;
  };
  return {
    askStatus,
    externalRef,
    say: (eventId: string, text: string) => {
      const event = replyEvent(text, { channel: CARD.channel, thread_ts: CARD.ts });
      return post(JSON.stringify({ ...event, event_id: eventId }));
    },
    supply: (triggerId: string) =>
      post(
        formOf(clickPayload({ pauseId, actionId: SUPPLY.actionId, triggerId, ...CARD })),
        "application/x-www-form-urlencoded",
      ),
    told: async () => {
      await listener.settled();
      return slack.callsTo("chat.postEphemeral").map((call) => call.body.text);
    },
  };
}

describe("a missing input asked in Slack, on a real application", () => {
  test("the card says what is missing and what to write, with no Approve / Reject; the reply pays the order", async ({
    app,
    recoverApp,
    clock,
  }) => {
    const ask = await asked(app, recoverApp, clock);
    expect(ask.externalRef).toBe(`${CARD.channel}:${CARD.ts}`);
    const card = slack.callsTo("chat.postMessage")[0]?.body ?? {};
    const text = JSON.stringify(card.blocks);
    expect(text).toContain("orderId: the order id; amount: the amount");
    expect(text).toContain("To answer, reply in this thread with a JSON object: {");
    expect(JSON.stringify(actionsOf(card))).not.toMatch(/Approve|Reject/u);

    expect(await ask.say("Ev1", JSON.stringify({ order: ORDER }))).toBe(200);
    expect(await ask.askStatus()).not.toBe(PauseStatus.Pending);
    expect(world.paid).toStrictEqual([]); // recorded, and run by nobody yet

    await clock.advance(seconds(31));
    await expect.poll(() => world.paid).toStrictEqual([ORDER]);
    expect(await ask.told()).toStrictEqual([]);
  });

  test("a reply nobody can read is told what to write and leaves the pause open for the next one", async ({
    app,
    recoverApp,
    clock,
  }) => {
    const ask = await asked(app, recoverApp, clock);
    expect(await ask.say("Ev1", "amount 12, currency EUR")).toBe(200);
    expect(await ask.askStatus()).toBe(PauseStatus.Pending);
    expect(await ask.told()).toStrictEqual([
      'I could not read that as an answer. Please write a JSON object: {"order": {"orderId": &lt;text&gt;, "amount": &lt;whole number&gt;}}.',
    ]);
    expect(await ask.say("Ev2", JSON.stringify({ order: ORDER }))).toBe(200);
    expect(await ask.askStatus()).not.toBe(PauseStatus.Pending);
  });

  test("a click is acknowledged once its answer is recorded, whatever the run does after; a second click is told so", async ({
    app,
    recoverApp,
    clock,
  }) => {
    const ask = await asked(app, recoverApp, clock);
    let runs = 0;
    world.onPay = () => {
      runs += 1;
      throw new Error("bank down");
    };
    expect(await ask.supply("t1")).toBe(200);
    expect(await ask.supply("t2")).toBe(200);
    expect(await ask.told()).toStrictEqual([
      "This request was already answered. This click or reply changed nothing.",
    ]);
    await clock.advance(seconds(31));
    await expect.poll(() => runs).toBeGreaterThan(0);
    expect(await ask.askStatus()).not.toBe(PauseStatus.Pending);
  });
});
