import { PauseClosedReason, PauseError, ValidationError } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { FakeTransportApp } from "@agboss/core/testing/contracts";
import { seconds } from "@agboss/core/units";
import { beforeEach, describe, expect, it } from "vitest";
import {
  slackWebhookListener,
  startSlackSocketMode,
  type SlackPauseApp,
  type SlackWebhookListener,
} from "../src/index.js";
import { CHANNEL_NAME, FakeApp, PAUSE, TENANT } from "./support/fake-app.js";
import { FakeSlack } from "./support/fake-slack.js";
import { FakeSockets, settle } from "./support/fake-socket.js";
import {
  SIGNING_SECRET,
  clickPayload,
  formOf,
  replyEvent,
  signedRequest,
  type ClickOptions,
} from "./support/signed.js";

let clock: VirtualClock;
let app: FakeApp;
let slack: FakeSlack;
let logged: string[];
let listener: SlackWebhookListener;

const logger = {
  warn: (code: string, facts?: object) => logged.push(`${code} ${JSON.stringify(facts)}`),
  debug: () => undefined,
};
const epoch = (): number => Math.floor(clock.now().getTime() / 1000);
const click = (options?: ClickOptions) =>
  signedRequest(formOf(clickPayload(options)), epoch(), "application/x-www-form-urlencoded");
const reply = (extra: Record<string, unknown> = {}) =>
  signedRequest(JSON.stringify(replyEvent("yes", extra)), epoch());
const status = async (request: ReturnType<typeof click>) =>
  (await listener.handler(request)).status;
/** What people were told, once everything in flight has settled. */
const told = async () => {
  await listener.settled();
  return slack.callsTo("chat.postEphemeral").map((call) => call.body);
};
const build = (extra: Partial<Parameters<typeof slackWebhookListener>[1]> = {}): void => {
  const options = { api: slack.api(clock), signingSecret: SIGNING_SECRET, logger };
  listener = slackWebhookListener(app, { ...options, channelName: CHANNEL_NAME, ...extra });
};

beforeEach(() => {
  clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  app = new FakeApp(new FakeTransportApp(clock));
  slack = new FakeSlack();
  logged = [];
  build();
});

describe("a listener starts only on an application that can queue an answer", () => {
  it.each([
    [
      "the webhook",
      (one: SlackPauseApp) =>
        slackWebhookListener(one, { api: slack.api(clock), signingSecret: "s" }),
    ],
    ["Socket Mode", (one: SlackPauseApp) => startSlackSocketMode(one, { api: slack.api(clock) })],
  ])("%s refuses one without enqueueResume, and never falls back to resume", (_name, start) => {
    const { services } = app;
    const old = {
      resolve: services.resolve.bind(services),
      listPauses: () => Promise.resolve({ items: [] }),
      resume: () => Promise.resolve({}),
    };
    expect(() => start(old as never)).toThrow(
      "@agboss/slack: app.enqueueResume (@agboss/core 0.1.4 or newer) is missing or empty",
    );
    expect(slack.calls).toStrictEqual([]);
  });
});

const CLOSED = "This request is already answered or closed.";
const UNFIT = "This request does not take that answer.";
const UNREAD = "I could not read that as an answer.";
const closed = { pauseId: PAUSE, tenantId: TENANT, reason: PauseClosedReason.Answered };

describe("a refusal that no retry can mend is acknowledged, and the person alone is told why", () => {
  it.each([
    ["Closed", new PauseError.Closed(closed), CLOSED],
    ["NotPaused", new PauseError.NotPaused({ message: "x" }), CLOSED],
    ["UnknownPause", new PauseError.UnknownPause({ message: "x" }), CLOSED],
    ["UninterpretableReply", new PauseError.UninterpretableReply({ message: "x" }), UNREAD],
    [
      "ChannelInterpreterMissing",
      new PauseError.ChannelInterpreterMissing({ message: "x" }),
      UNFIT,
    ],
    ["DtoInvalid", new ValidationError.DtoInvalid({ message: "x", dto: "D", issues: [] }), UNFIT],
  ])("%s: 200 for a click and for a reply", async (_name, error, text) => {
    app.failures = [error, error];
    expect([await status(click()), await status(reply())]).toStrictEqual([200, 200]);
    expect(await told()).toStrictEqual([
      { channel: "C100", user: "U_APPROVER", text },
      { channel: "C100", user: "U_REPLIER", text, thread_ts: "111.222" },
    ]);
    expect(logged).toStrictEqual([]);
  });

  it("an answer not taken is told once, whatever Slack sends again", async () => {
    app.failures = [new PauseError.UninterpretableReply({ message: "x" })];
    const request = reply();
    expect([await status(request), await status(request)]).toStrictEqual([200, 200]);
    expect(await told()).toHaveLength(1);
    expect(app.seen).toHaveLength(1);
  });

  it("a person who may not answer is told; Slack's retry of it is acknowledged", async () => {
    app.refused.add("U_REPLIER");
    const request = reply();
    expect([await status(request), await status(request)]).toStrictEqual([403, 200]);
    expect(await told()).toMatchObject([{ text: "You may not answer this request." }]);
  });

  it("a click on a card already closed, on a pause that is gone, or from a team not allowed is told", async () => {
    await listener.handler(click());
    await listener.handler(click({ triggerId: "t2" }));
    await listener.handler(click({ triggerId: "t3", pauseId: "f".repeat(32) }));
    expect((await told()).map((one) => one.text)).toStrictEqual([CLOSED, CLOSED]);
    build({ allowedTeamIds: ["T_OTHER"] });
    await listener.handler(click());
    expect((await told()).at(-1)?.text).toBe("You may not answer this request.");
  });

  it("a click not bound to its card is told; a reply in another listener's thread is not", async () => {
    build({ channelName: "payout-slack" });
    expect([await status(click()), await status(reply())]).toStrictEqual([403, 403]);
    expect((await told()).map((one) => one.text)).toStrictEqual(["This button is not valid."]);
  });

  it("an answer that was recorded, and a payload for no pause, are told nothing: the card says it", async () => {
    await listener.handler(reply({ thread_ts: "5.5" }));
    await listener.handler(click({ actionId: "other" }));
    await listener.handler(click({ triggerId: "t2" }));
    expect(await told()).toStrictEqual([]);
    expect(app.recorded).toHaveLength(1);
  });

  it("a failure to tell is logged by its class and changes nothing", async () => {
    slack.scripted.set("chat.postEphemeral", [
      { status: 200, body: { ok: false, error: "user_not_in_channel" } },
    ]);
    app.failures = [new PauseError.NotPaused({ message: "x" })];
    expect(await status(click())).toBe(200);
    await listener.settled();
    expect(logged).toStrictEqual(['slack.tell-failed {"error":"SlackApiError"}']);
  });
});

describe("an acknowledgement means the answer is recorded", () => {
  it("a click whose recording outlasts the budget and then fails was never told 200; the person is told to press again", async () => {
    let release: () => void = () => undefined;
    app.gate = new Promise<void>((resolve) => (release = resolve));
    app.failures = [new Error("store down")];
    const pending = listener.handler(click());
    await settle();
    await clock.advance(seconds(2.5));
    expect((await pending).status).toBe(503);
    release();
    expect(await told()).toStrictEqual([
      {
        channel: "C100",
        user: "U_APPROVER",
        text: "Your answer was not recorded. Please press the button again.",
      },
    ]);
  });

  it("does not wait for the words to arrive; settled() does", async () => {
    let arrive: () => void = () => undefined;
    slack.gates.set("chat.postEphemeral", new Promise<void>((resolve) => (arrive = resolve)));
    app.failures = [new PauseError.NotPaused({ message: "x" })];
    expect(await status(click())).toBe(200);
    let isSettled = false;
    const settled = listener.settled().then(() => (isSettled = true));
    await settle();
    expect(isSettled).toBe(false);
    arrive();
    await settled;
  });

  it("a reply that failed is told once while Slack sends it again, and is then recorded", async () => {
    app.failures = [new Error("down"), new Error("down")];
    const request = reply();
    const statuses = [await status(request), await status(request), await status(request)];
    expect(statuses).toStrictEqual([500, 500, 200]);
    expect((await told()).map((one) => one.text)).toStrictEqual([
      "Your answer is not recorded yet. If the card does not change soon, please send it again.",
    ]);
    expect(app.recorded).toHaveLength(1);
  });

  it("a retry that joins a recording fails with it", async () => {
    let release: () => void = () => undefined;
    app.gate = new Promise<void>((resolve) => (release = resolve));
    app.failures = [new Error("down")];
    const request = click();
    const both = [status(request), status(request)];
    await settle();
    release();
    expect(await Promise.all(both)).toStrictEqual([500, 500]);
    expect(await status(request)).toBe(200);
  });

  it("Socket Mode does not acknowledge an answer that was not recorded; the redelivery is", async () => {
    const sockets = new FakeSockets();
    const options = { api: slack.api(clock), channelName: CHANNEL_NAME, logger };
    const handle = startSlackSocketMode(app, { ...options, sockets: sockets.factory });
    await settle();
    const [socket] = sockets.opened;
    socket?.hello();
    await settle();
    app.failures = [new Error("down")];
    const payload = replyEvent("yes");
    socket?.receive({ envelope_id: "e1", type: "events_api", payload });
    await settle();
    expect(socket?.sent).toStrictEqual([]);
    socket?.receive({ envelope_id: "e2", type: "events_api", payload });
    await handle.stop();
    expect(socket?.sent).toStrictEqual([{ envelope_id: "e2" }]);
    expect(app.recorded).toHaveLength(1);
  });
});
