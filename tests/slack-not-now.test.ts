/**
 * An answer this instance cannot take now and another one may (`mayPass`): during a rolling deployment the pause's channel may be
 * another build's. The person is told, and Slack is never told that the answer was taken.
 */
import { ExecutionError } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { FakeTransportApp } from "@agboss/core/testing/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { slackWebhookListener, startSlackSocketMode } from "../src/index.js";
import { CHANNEL_NAME, FakeApp } from "./support/fake-app.js";
import { FakeSlack } from "./support/fake-slack.js";
import { FakeSockets, settle } from "./support/fake-socket.js";
import {
  SIGNING_SECRET,
  clickPayload,
  formOf,
  replyEvent,
  signedRequest,
} from "./support/signed.js";

const NOT_NOW =
  "Your answer cannot be taken right now and was not recorded. Please try again in a few minutes.";
const logger = { warn: () => undefined, debug: () => undefined };
const otherBuilds = (): Error =>
  new ExecutionError.IncompatibleResume({ message: "another build" } as never);

let clock: VirtualClock;
let app: FakeApp;
let slack: FakeSlack;

beforeEach(() => {
  clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  app = new FakeApp(new FakeTransportApp(clock));
  slack = new FakeSlack();
});

function listening() {
  const options = { api: slack.api(clock), channelName: CHANNEL_NAME, logger };
  const listener = slackWebhookListener(app, { ...options, signingSecret: SIGNING_SECRET });
  const post = async (body: string, type?: string) => {
    const at = Math.floor(clock.now().getTime() / 1000);
    const { status } = await listener.handle(signedRequest(body, at, type));
    await listener.settled();
    return status;
  };
  return {
    click: (triggerId: string) =>
      post(formOf(clickPayload({ triggerId })), "application/x-www-form-urlencoded"),
    reply: (eventId: string) => post(JSON.stringify({ ...replyEvent("yes"), event_id: eventId })),
  };
}

const told = () => slack.callsTo("chat.postEphemeral").map((call) => call.body.text);

describe("an answer another instance may take", () => {
  it("a click is a 5xx, never a 200, and the person is told to try again; the next press is recorded", async () => {
    app.failures = [otherBuilds()];
    const { click } = listening();
    expect(await click("t1")).toBe(500);
    expect(told()).toStrictEqual([NOT_NOW]);
    expect(await click("t2")).toBe(200);
    expect(app.recorded).toHaveLength(1);
  });

  it("a reply is delivered again by Slack, told once, and recorded once by the instance that can", async () => {
    app.failures = [otherBuilds(), otherBuilds()];
    const { reply } = listening();
    expect([await reply("E1"), await reply("E1"), await reply("E1"), await reply("E1")]).toEqual([
      500, 500, 200, 200,
    ]);
    expect(told()).toStrictEqual([NOT_NOW]);
    expect(app.recorded).toHaveLength(1);
  });

  it("when Slack's repeats are used up the request is still open: the person, told so, writes again", async () => {
    app.failures = Array.from({ length: 4 }, otherBuilds);
    const { reply } = listening();
    for (let delivery = 0; delivery < 4; delivery += 1) expect(await reply("E1")).toBe(500);
    expect(app.recorded).toStrictEqual([]);
    expect(told()).toStrictEqual([NOT_NOW]);
    expect(slack.callsTo("chat.update")).toStrictEqual([]); // the card says nothing else
    expect(await reply("E2")).toBe(200);
    expect(app.recorded).toHaveLength(1);
  });

  it("Socket Mode does not acknowledge it; the redelivered envelope is recorded and acknowledged", async () => {
    const sockets = new FakeSockets();
    const options = { api: slack.api(clock), channelName: CHANNEL_NAME, logger };
    const handle = startSlackSocketMode(app, { ...options, sockets: sockets.factory });
    await settle();
    const [socket] = sockets.opened;
    socket?.hello();
    await settle();
    app.failures = [otherBuilds()];
    const payload = replyEvent("yes");
    socket?.receive({ envelope_id: "e1", type: "events_api", payload });
    await settle();
    expect(socket?.sent).toStrictEqual([]);
    expect(told()).toStrictEqual([NOT_NOW]);
    socket?.receive({ envelope_id: "e2", type: "events_api", payload });
    await handle.stop();
    expect(socket?.sent).toStrictEqual([{ envelope_id: "e2" }]);
    expect(app.recorded).toHaveLength(1);
  });
});
