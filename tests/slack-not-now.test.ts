/**
 * An answer this instance cannot take now and another one may (`mayPass`): during a rolling deployment the pause's channel may be
 * another build's. The person is told, and Slack is never told that the answer was taken.
 */
import { ExecutionError, PauseError } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { FakeTransportApp } from "@agboss/core/testing/contracts";
import { seconds } from "@agboss/core/units";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
  "We could not check your answer yet. We keep trying for a few minutes and it may still count; you need not answer again.";
const CLICK_NOT_NOW =
  "We could not check your answer, and Slack does not send a click again. Look at the card before you answer again.";
const CLICK_NOT_KNOWN =
  "We do not know whether your answer was saved. Look at the card before you answer again.";
const UNCONFIRMED = "We could not confirm your answer. Look at the card before you answer again.";
const errors: string[] = [];
const logger = {
  warn: () => undefined,
  error: (code: string) => errors.push(code),
  debug: () => undefined,
};
const otherBuilds = (): Error =>
  new ExecutionError.IncompatibleResume({ message: "another build" } as never);

let clock: VirtualClock;
let app: FakeApp;
let slack: FakeSlack;

beforeEach(() => {
  errors.length = 0;
  clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  app = new FakeApp(new FakeTransportApp(clock));
  slack = new FakeSlack();
});

function listening() {
  const options = { api: slack.api(clock), channelName: CHANNEL_NAME, logger };
  const listener = slackWebhookListener(app, { ...options, signingSecret: SIGNING_SECRET });
  const post = async (body: string, type?: string, extra?: Record<string, string>) => {
    const at = Math.floor(clock.now().getTime() / 1000);
    const { status } = await listener.handle(signedRequest(body, at, type, extra));
    await listener.settled();
    return status;
  };
  return {
    click: (triggerId: string) =>
      post(formOf(clickPayload({ triggerId })), "application/x-www-form-urlencoded"),
    reply: (eventId: string, extra?: Record<string, string>, event?: Record<string, unknown>) =>
      post(JSON.stringify({ ...replyEvent("yes", event), event_id: eventId }), undefined, extra),
  };
}

const told = () => slack.callsTo("chat.postEphemeral").map((call) => call.body.text);

describe("an answer another instance may take", () => {
  it("a click is a 5xx, never a 200, and the person is told to look at the card; the next press is recorded", async () => {
    app.failures = [otherBuilds()];
    const { click } = listening();
    expect(await click("t1")).toBe(500);
    expect(told()).toStrictEqual([CLICK_NOT_NOW]);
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

  it("Slack's last repeat ends it, however soon it came: a 200, an error in the log, and the second text", async () => {
    app.failures = Array.from({ length: 4 }, otherBuilds);
    const { reply } = listening();
    expect(await reply("E1")).toBe(500);
    for (const retry of ["1", "2"])
      expect(await reply("E1", { "X-Slack-Retry-Num": retry })).toBe(500);
    expect(await reply("E1", { "X-Slack-Retry-Num": "3" })).toBe(200);
    expect(app.recorded).toStrictEqual([]);
    expect(told()).toStrictEqual([NOT_NOW, UNCONFIRMED]);
    expect(errors).toStrictEqual(["slack.answer-unconfirmed"]);
    expect(slack.callsTo("chat.update")).toStrictEqual([]); // the card says nothing else
    expect(await reply("E2")).toBe(200);
    expect(app.recorded).toHaveLength(1);
  });

  it("five minutes after the person wrote it is let go too, whatever failed; its repeat is told nothing more", async () => {
    app.failures = [new Error("store down"), new Error("store down"), new Error("store down")];
    const { reply } = listening();
    expect(await reply("E1")).toBe(500);
    await clock.advance(seconds(299));
    expect(await reply("E1")).toBe(500);
    await clock.advance(seconds(1));
    expect([await reply("E1"), await reply("E1")]).toStrictEqual([200, 200]);
    expect(app.seen).toHaveLength(3);
    expect(told()).toStrictEqual([NOT_NOW, UNCONFIRMED]);
  });

  it("a permit that failed says nothing of the person: they are not told that they may not answer", async () => {
    const cause = new Error("the directory is down");
    app.failures = [new PauseError.PermissionDenied({ message: "permitAnswer failed", cause })];
    const { reply } = listening();
    expect([await reply("E1"), await reply("E1")]).toStrictEqual([500, 200]);
    expect(told()).toStrictEqual([NOT_NOW]);
    expect(app.recorded).toHaveLength(1);
  });

  it("talk in a thread nobody could look up is let go after five minutes, and told nothing", async () => {
    const find = vi.spyOn(app, "findPauses").mockRejectedValue(new Error("store down"));
    const { reply } = listening();
    expect(await reply("E1")).toBe(500);
    await clock.advance(seconds(300));
    expect(await reply("E1")).toBe(200);
    expect(told()).toStrictEqual([]);
    expect(errors).toStrictEqual(["slack.answer-unconfirmed"]);
    expect(find).toHaveBeenCalledTimes(2);
  });

  it("a card of a channel this build no longer has is known to be one: its person is told in the thread", async () => {
    vi.spyOn(app, "findPauses").mockRejectedValue(otherBuilds());
    const { reply } = listening();
    expect(await reply("E1")).toBe(500);
    expect(told()).toStrictEqual([NOT_NOW]);
  });

  it("an answer Slack gives no time of is not waited for", async () => {
    app.failures = [otherBuilds()];
    const { reply } = listening();
    expect(await reply("E1", {}, { ts: "" })).toBe(200);
    expect(told()).toStrictEqual([UNCONFIRMED]);
  });

  it("no text says that the answer was not taken, or asks to press again", () => {
    for (const text of [NOT_NOW, CLICK_NOT_NOW, CLICK_NOT_KNOWN, UNCONFIRMED])
      expect(text).not.toMatch(/not (?:taken|recorded|accepted)|press|refused|try again/iu);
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
