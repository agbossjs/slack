import { Channel, HoldMissingInputTask, PauseError, PauseStatus } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { FakeTransportApp } from "@agboss/core/testing/contracts";
import { days } from "@agboss/core/units";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SlackChannel, slackWebhookListener, startSlackSocketMode } from "../src/index.js";
import { CHANNEL_NAME, FakeApp, PAUSE, TENANT } from "./support/fake-app.js";
import { FakeSlack, actionsOf } from "./support/fake-slack.js";
import { FakeSockets, settle } from "./support/fake-socket.js";
import { SIGNING_SECRET, replyEvent, signedRequest } from "./support/signed.js";

// #1571: the hold policy's ask for a node's missing required input — a pause of the built-in HoldMissingInputTask
// that a person answers with the value, in words, in the thread of the card. It has no answer a button could carry
let slack: FakeSlack;
let clock: VirtualClock;

@Channel({
  name: CHANNEL_NAME,
  description: "Asks for a missing node input in Slack",
  target: HoldMissingInputTask,
  ttl: days(1),
})
class MissingInputSlack extends SlackChannel<HoldMissingInputTask> {
  // no parameters: a `@Channel` without `deps` is built by the container with none
  constructor() {
    super({ api: slack.api(clock), channel: "C100" });
  }
}

const ASK = {
  pauseId: PAUSE,
  input: {
    workflow: "refund-flow",
    node: "pay",
    fields: ["amount", "currency"],
    expected: [
      {
        field: "amount",
        slot: "pay.amount",
        dtoName: "Money",
        description: "value: how much",
        producers: ["quote"],
      },
      {
        field: "currency",
        slot: "pay.currency",
        dtoName: "Text",
        description: "code: which",
        producers: ["quote", "fx"],
      },
    ],
    expectedReply: 'a JSON object: {"amount": {"value": <number>}, "currency": {"code": <text>}}',
  },
  trail: [],
};
const REPLY = "amount 12, currency EUR";
const RESUMED = {
  request: { pauseId: PAUSE, reply: REPLY },
  options: { tenantId: TENANT, actor: { id: "U_REPLIER", orgId: "T_ACME" } },
};

let app: FakeApp;

beforeEach(() => {
  clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  slack = new FakeSlack();
  app = new FakeApp(new FakeTransportApp(clock));
});

/** Posts the card and gives the reply a person writes in its thread. */
async function replyInThread(text: string): Promise<Record<string, unknown>> {
  const sent = await new MissingInputSlack().send(ASK as never);
  const [channel, ts] = ((sent as { externalRef?: string }).externalRef ?? "").split(":");
  return replyEvent(text, { channel, thread_ts: ts });
}

const post = (event: Record<string, unknown>) =>
  slackWebhookListener(app, {
    api: slack.api(clock),
    signingSecret: SIGNING_SECRET,
    channelName: CHANNEL_NAME,
  }).handle(signedRequest(JSON.stringify(event), clock.now().getTime() / 1000));

describe("the ask for a missing input (HoldMissingInputTask, #1571)", () => {
  it("renders the node and every expected field — slot, shape and producers — in the card, with no buttons", async () => {
    await new MissingInputSlack().send(ASK as never);
    const body = slack.callsTo("chat.postMessage")[0]?.body ?? {};
    const blocks = body.blocks as { type: string; text?: { text: string } }[];
    const section = blocks.find((block) => block.type === "section")?.text?.text;
    expect(section?.split("\n")).toStrictEqual([
      "*workflow:* refund-flow",
      "*node:* pay",
      "*amount:* value: how much (Money, slot pay.amount, from quote)",
      "*currency:* code: which (Text, slot pay.currency, from quote, fx)",
      'To answer, reply in this thread with a JSON object: {"amount": {"value": &lt;number&gt;}, "currency": {"code": &lt;text&gt;}}',
    ]);
    expect(actionsOf(body)).toStrictEqual([]);
  });

  it("takes a person's threaded free-text answer by webhook: the pause is resumed with their words", async () => {
    expect((await post(await replyInThread(REPLY))).status).toBe(200);
    expect(app.recorded).toStrictEqual([RESUMED]);
  });

  it("takes it by Socket Mode", async () => {
    const event = await replyInThread(REPLY);
    const sockets = new FakeSockets();
    const handle = startSlackSocketMode(app, {
      api: slack.api(clock),
      sockets: sockets.factory,
      channelName: CHANNEL_NAME,
    });
    await settle();
    sockets.opened[0]?.hello();
    await settle();
    sockets.opened[0]?.receive({ envelope_id: "e1", type: "events_api", payload: event });
    await handle.stop();
    expect(app.recorded).toStrictEqual([RESUMED]);
  });

  it("a reply the interpreter cannot read leaves the pause pending, and the next one answers it", async () => {
    app.failures = [
      new PauseError.UninterpretableReply({ message: "no value", expected: "<text>" }),
    ];
    const unread = await replyInThread("hm, let me think");
    expect((await post(unread)).status).toBe(200);
    await vi.waitFor(() => {
      // escaped: Slack would read <text> as a link
      expect(slack.callsTo("chat.postEphemeral")[0]?.body.text).toBe(
        "I could not read that as an answer. Please write &lt;text&gt;.",
      );
    });
    expect(app.recorded).toStrictEqual([]);
    expect(app.pauses.find((one) => one.pauseId === PAUSE)?.status).toBe(PauseStatus.Pending);
    const next = { ...(await replyInThread(REPLY)), event_id: "Ev2" };
    expect((await post(next)).status).toBe(200);
    expect(app.recorded).toStrictEqual([RESUMED]);
  });
});
