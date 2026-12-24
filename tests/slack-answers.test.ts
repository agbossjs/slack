import {
  ConfigError,
  ExecutionError,
  LimitError,
  PauseClosedReason,
  PauseError,
  PauseStatus,
  ValidationError,
} from "@agboss/core";
import { usd } from "@agboss/core/units";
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
  error: (code: string, facts?: object) => logged.push(`${code} ${JSON.stringify(facts)}`),
  debug: () => undefined,
};
const epoch = (): number => Math.floor(clock.now().getTime() / 1000);
const click = (options?: ClickOptions) =>
  signedRequest(formOf(clickPayload(options)), epoch(), "application/x-www-form-urlencoded");
const reply = (extra: Record<string, unknown> = {}) =>
  signedRequest(JSON.stringify(replyEvent("yes", extra)), epoch());
const status = async (request: ReturnType<typeof click>) => (await listener.handle(request)).status;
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

const own = () => ({ api: slack.api(clock), channelName: CHANNEL_NAME });

describe("a listener starts only on an application whose recorded answers somebody continues", () => {
  it.each([
    [
      "the webhook",
      (one: SlackPauseApp) => slackWebhookListener(one, { ...own(), signingSecret: "s" }),
    ],
    ["Socket Mode", (one: SlackPauseApp) => startSlackSocketMode(one, own())],
  ])(
    "%s refuses any other, and a wrapper of an application, before it calls Slack",
    (_name, start) => {
      const idle = new FakeTransportApp(clock, { unansweredWhy: "no worker shares its stores" });
      expect(() => start(idle)).toThrow(ConfigError.Option);
      const wrapper = {
        resolve: idle.resolve.bind(idle),
        enqueueResume: idle.enqueueResume.bind(idle),
      };
      expect(() => start(wrapper)).toThrow("not an application instance");
      expect(slack.calls).toStrictEqual([]);
    },
  );
});

const ANSWERED = "This request was already answered.";
const CLOSED = "This request is closed.";
const GONE = "This button is not valid any more.";
const UNFIT = "This request does not take that answer.";
const REFUSED = "You may not answer this request.";
const UNREAD = "I could not read that as an answer.";
const closed = { pauseId: PAUSE, tenantId: TENANT };

describe("a refusal that no retry can mend is acknowledged, and the person alone is told why", () => {
  it.each([
    [
      "Closed, for it was answered",
      new PauseError.Closed({ ...closed, reason: PauseClosedReason.Answered }),
      ANSWERED,
    ],
    [
      "Closed, for it expired",
      new PauseError.Closed({ ...closed, reason: PauseClosedReason.Expired }),
      CLOSED,
    ],
    ["UnknownPause", new PauseError.UnknownPause({ message: "x" }), CLOSED],
    ["UninterpretableReply", new PauseError.UninterpretableReply({ message: "x" }), UNREAD],
    [
      "ChannelInterpreterMissing",
      new PauseError.ChannelInterpreterMissing({ message: "x" }),
      UNREAD,
    ],
    ["DtoInvalid", new ValidationError.DtoInvalid({ message: "x", dto: "D", issues: [] }), UNFIT],
    ["PermissionDenied", new PauseError.PermissionDenied({ message: "x" }), REFUSED],
    [
      "Held",
      new ExecutionError.Held({ message: "x" }),
      "This request is on hold. Please answer again later.",
    ],
    [
      "LimitReached",
      new LimitError.Steps({
        message: "x",
        path: ["wf"],
        spentUsd: usd(0),
        limit: 1,
        actual: 2,
        workflow: "wf",
      }),
      "Your answer was not recorded: this run has reached one of its limits.",
    ],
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
    expect([await status(request), await status(request)]).toStrictEqual([200, 200]);
    expect(await told()).toMatchObject([{ text: "You may not answer this request." }]);
  });

  it("a click on a card already closed, on a pause that is gone, or from a team not allowed is told", async () => {
    await listener.handle(click());
    await listener.handle(click({ triggerId: "t2" }));
    await listener.handle(click({ triggerId: "t3", pauseId: "f".repeat(32) }));
    expect((await told()).map((one) => one.text)).toStrictEqual([ANSWERED, GONE]);
    build({ allowedTeamIds: ["T_OTHER"] });
    await listener.handle(click());
    expect((await told()).at(-1)?.text).toBe("You may not answer this request.");
  });

  it("a closed card is told of once for a person, however often they click; talk in its thread gets no word", async () => {
    const [pause] = app.pauses;
    if (pause === undefined) throw new Error("the application has a pause");
    app.pauses[0] = { ...pause, status: PauseStatus.Taken };
    for (const triggerId of ["t1", "t2", "t3"]) await listener.handle(click({ triggerId }));
    await listener.handle(click({ triggerId: "t4", userId: "U_OTHER" }));
    await listener.handle(reply());
    expect((await told()).map((one) => [one.user, one.text])).toStrictEqual([
      ["U_APPROVER", ANSWERED],
      ["U_OTHER", ANSWERED],
    ]);
    expect(app.recorded).toStrictEqual([]);
  });

  it("an expired card is told of once for a person, however often they click", async () => {
    app.failures = [
      new PauseError.Closed({ ...closed, reason: PauseClosedReason.Expired }),
      new PauseError.Closed({ ...closed, reason: PauseClosedReason.Expired }),
    ];
    await listener.handle(click({ triggerId: "e1" }));
    await listener.handle(click({ triggerId: "e2" }));
    expect((await told()).map((one) => [one.user, one.text])).toStrictEqual([
      ["U_APPROVER", CLOSED],
    ]);
  });

  it("a reply whose tenant could not be resolved is told that it may still count, and its retry is taken", async () => {
    let isDown = true;
    build({ resolveTenantId: () => (isDown ? Promise.reject(new Error("down")) : TENANT) });
    const request = reply();
    expect(await status(request)).toBeGreaterThanOrEqual(500);
    expect((await told()).map((one) => one.text)).toStrictEqual([
      expect.stringContaining("it may still count"),
    ]);
    expect(logged).toStrictEqual(['slack.dispatch-failed {"error":"TenantNotResolvedError"}']);
    isDown = false;
    expect(await status(request)).toBe(200);
    expect(app.recorded).toHaveLength(1);
  });

  it("a click not bound to its card is told; a card of another channel's pause answers nothing", async () => {
    await listener.handle(click({ ts: "9.9" }));
    build({ channelName: "payout-slack" });
    expect([await status(click()), await status(reply())]).toStrictEqual([200, 200]);
    expect((await told()).map((one) => one.text)).toStrictEqual([
      "This button is not valid.",
      GONE,
    ]);
    expect(app.seen).toStrictEqual([]);
  });

  it("a reply matching a pause of another channel from a careless lookup is ignored silently", async () => {
    const [pause] = app.pauses;
    if (pause === undefined) throw new Error("the application has a pause");
    app.findPauses = () => Promise.resolve({ items: [{ ...pause, channel: "other-channel" }] });
    expect(await status(reply())).toBe(200);
    expect(await told()).toStrictEqual([]);
    expect(app.seen).toStrictEqual([]);
  });

  it("an answer that was recorded, and a payload for no pause, are told nothing: the card says it", async () => {
    await listener.handle(reply({ thread_ts: "5.5" }));
    await listener.handle(click({ actionId: "other" }));
    await listener.handle(click({ triggerId: "t2" }));
    expect(await told()).toStrictEqual([]);
    expect(app.recorded).toHaveLength(1);
  });

  it("a failure to tell is logged by its class and changes nothing", async () => {
    slack.scripted.set("chat.postEphemeral", [
      { status: 200, body: { ok: false, error: "user_not_in_channel" } },
    ]);
    app.failures = [new PauseError.UnknownPause({ message: "x" })];
    expect(await status(click())).toBe(200);
    await listener.settled();
    expect(logged).toStrictEqual(['slack.tell-failed {"error":"SlackApiError"}']);
  });
});

describe("group membership checks and failures", () => {
  it("logs the failure code when Slack cannot be checked and keeps non-refusal errors as 500", async () => {
    const [pause] = app.pauses;
    if (pause === undefined) throw new Error("the application has a pause");
    app.pauses[0] = { ...pause, assigneeGroups: ["C0ROOM"] };
    slack.scripted.set("conversations.members", [
      { status: 200, body: { ok: false, error: "missing_scope" } },
    ]);
    app.failures = [new Error("store down")];
    expect(await status(click())).toBe(500);
    expect(logged).toStrictEqual([
      'slack.membership-unchecked {"reason":"missing_scope"}',
      'slack.dispatch-failed {"error":"Error"}',
    ]);
  });

  it("logs timeout when a membership lookup exceeds its deadline", async () => {
    const [pause] = app.pauses;
    if (pause === undefined) throw new Error("the application has a pause");
    app.pauses[0] = { ...pause, assigneeGroups: ["C0ROOM"] };
    slack.gates.set("conversations.members", new Promise<void>(() => undefined));
    app.failures = [new PauseError.PermissionDenied({ message: "x" })];
    const pending = status(click());
    await settle();
    await clock.advance(seconds(2));
    expect(await pending).toBe(200);
    expect(logged).toStrictEqual(['slack.membership-unchecked {"reason":"timeout"}']);
  });

  it("reports a normal refusal when one group confirms membership even if another cannot be checked", async () => {
    const [pause] = app.pauses;
    if (pause === undefined) throw new Error("the application has a pause");
    app.pauses[0] = { ...pause, assigneeGroups: ["C0ROOM", "S0TEAM"] };
    slack.members.set("S0TEAM", ["U_APPROVER"]);
    slack.scripted.set("conversations.members", [
      { status: 200, body: { ok: false, error: "missing_scope" } },
    ]);
    app.failures = [new PauseError.PermissionDenied({ message: "x" })];
    expect(await status(click())).toBe(200);
    expect((await told()).map((one) => one.text)).toStrictEqual([REFUSED]);
  });

  it("skips Slack lookups and keeps the original actor when a pause names no groups", async () => {
    expect(await status(click())).toBe(200);
    expect(slack.callsTo("conversations.members")).toStrictEqual([]);
    expect(slack.callsTo("usergroups.users.list")).toStrictEqual([]);
    const actor = app.seen[0]?.options?.actor;
    expect(actor).toStrictEqual({ id: "U_APPROVER", orgId: "T_ACME" });
    expect(Object.isFrozen(actor)).toBe(false);
  });
});

describe("action and reply verdicts across pause presence and team access", () => {
  it.each([
    ["action", true, true, true, []],
    ["action", true, false, false, [REFUSED]],
    ["action", false, true, false, [GONE]],
    ["action", false, false, false, [REFUSED]],
    ["reply", true, true, true, []],
    ["reply", true, false, false, [REFUSED]],
    ["reply", false, true, false, []],
    ["reply", false, false, false, []],
  ] as const)(
    "%s with found=%s and teamAllowed=%s -> recorded=%s",
    async (kind, hasPause, isAllowed, isRecorded, messages) => {
      if (!hasPause) app.pauses.length = 0;
      build({ allowedTeamIds: [isAllowed ? "T_ACME" : "T_OTHER"] });
      const request = kind === "action" ? click() : reply();
      expect(await status(request)).toBe(200);
      expect(app.recorded).toHaveLength(isRecorded ? 1 : 0);
      expect((await told()).map((one) => one.text)).toStrictEqual(messages);
    },
  );

  it.each([
    ["reply", []],
    ["action", [REFUSED]],
  ] as const)(
    "an unbound %s from a refused team matches the pre-refactor verdict",
    async (kind, messages) => {
      const [pause] = app.pauses;
      if (pause === undefined) throw new Error("the application has a pause");
      app.findPauses = () => Promise.resolve({ items: [{ ...pause, channel: "other-channel" }] });
      build({ allowedTeamIds: ["T_OTHER"] });
      expect(await status(kind === "action" ? click() : reply())).toBe(200);
      expect(app.recorded).toHaveLength(0);
      expect((await told()).map((one) => one.text)).toStrictEqual(messages);
    },
  );
});

describe("an acknowledgement means the answer is recorded", () => {
  it("a click whose recording outlasts the budget and then fails was never told 200; the person is told to look at the card", async () => {
    let release: () => void = () => undefined;
    app.gate = new Promise<void>((resolve) => (release = resolve));
    app.failures = [new Error("store down")];
    const pending = listener.handle(click());
    await settle();
    await clock.advance(seconds(2.5));
    expect((await pending).status).toBe(503);
    release();
    expect(await told()).toStrictEqual([
      {
        channel: "C100",
        user: "U_APPROVER",
        text: "We do not know whether your answer was saved. Look at the card before you answer again.",
      },
    ]);
  });

  it("does not wait for the words to arrive; settled() does", async () => {
    let arrive: () => void = () => undefined;
    slack.gates.set("chat.postEphemeral", new Promise<void>((resolve) => (arrive = resolve)));
    app.failures = [new PauseError.UnknownPause({ message: "x" })];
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
      "We could not check your answer yet. We keep trying for a few minutes and it may still count; you need not answer again.",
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

/** A thread the app can see and that holds none of its cards. */
const ELSEWHERE = { thread_ts: "555.000", ts: "1767603600.000900" };

describe("people are told only of a card's thread", () => {
  it("a guest who writes in any other thread is told nothing; below a card they are told that they may not answer", async () => {
    build({ allowedTeamIds: ["T_ACME"] });
    expect(await status(reply({ ...ELSEWHERE, user_team: "T_GUEST" }))).toBe(200);
    expect(await told()).toStrictEqual([]);
    const below = { ...replyEvent("yes", { user_team: "T_GUEST" }), event_id: "E-guest" };
    expect(await status(signedRequest(JSON.stringify(below), epoch()))).toBe(200);
    expect((await told()).map((one) => one.text)).toStrictEqual([REFUSED]);
    expect(app.recorded).toStrictEqual([]);
  });

  it("a guest's click is refused in the same words, whether its request is open or not", async () => {
    build({ allowedTeamIds: ["T_OTHER"] });
    await status(click());
    await status(click({ pauseId: "f".repeat(32), triggerId: "t2" }));
    expect((await told()).map((one) => one.text)).toStrictEqual([REFUSED, REFUSED]);
  });

  it("while no card can be looked up a reply is told nothing, for its thread may hold none; a click is told", async () => {
    app.findPauses = () => Promise.reject(new Error("store down"));
    expect(await status(reply(ELSEWHERE))).toBe(500);
    expect(await told()).toStrictEqual([]);
    expect(await status(click())).toBe(500);
    expect(await told()).toHaveLength(1);
  });
});

describe("a reply that is not the answer alone", () => {
  it.each([
    ["with a code block below it", "amount: 5000\n```wrong, it is 50```", "send the answer alone"],
    ["with a quote below it", "5000\n&gt; or 50?", "send the answer alone"],
    ["in a code block", "```amount: 5```", "as plain text, in the form the card shows"],
  ])("%s is not recorded, and the person is told how to write it", async (_name, text, how) => {
    const request = signedRequest(JSON.stringify(replyEvent(text)), epoch());
    expect(await status(request)).toBe(200);
    expect(await status(request)).toBe(200);
    expect(app.seen).toStrictEqual([]);
    const [one, ...more] = await told();
    expect(one?.text).toContain("Nothing was recorded, because");
    expect(one?.text).toContain(how);
    expect(more).toStrictEqual([]);
  });

  it("in a thread that holds no card nobody is told anything", async () => {
    const payload = replyEvent("see\n```log```", ELSEWHERE);
    expect(await status(signedRequest(JSON.stringify(payload), epoch()))).toBe(200);
    expect(await told()).toStrictEqual([]);
  });
});

describe("the choice of the request", () => {
  it("is the card of the thread alone: a reply in a closed card's thread never answers another, whatever it says", async () => {
    const other = "e".repeat(32);
    app.failures = [
      new PauseError.Closed({ ...closed, reason: PauseClosedReason.Answered }),
      new PauseError.Closed({ ...closed, reason: PauseClosedReason.Answered }),
    ];
    const text = `yes ${other} Request id: ${other}`;
    await status(signedRequest(JSON.stringify(replyEvent(text)), epoch()));
    expect(app.seen.map((one) => one.request.pauseId)).toStrictEqual([PAUSE]);
    expect(app.recorded).toStrictEqual([]);
  });
});

describe("a reply is recorded as the person typed it", () => {
  it.each([
    ["Smith &amp; Co", "Smith & Co"],
    ["<mailto:a@b.com|a@b.com>", "a@b.com"],
    ["&amp;amp;", "&amp;"],
  ])("%s", async (wire, typed) => {
    await status(signedRequest(JSON.stringify(replyEvent(wire)), epoch()));
    expect(app.recorded[0]?.request).toMatchObject({ reply: typed });
  });
});

describe("an outage is told once for a request, to each person who answers it", () => {
  const down = () => new Error("store down");
  const say = (text: string, id: string, extra: Record<string, unknown> = {}) =>
    status(signedRequest(JSON.stringify({ ...replyEvent(text, extra), event_id: id }), epoch()));

  it("however many of their replies fail; again in the next one, which starts after an answer was recorded", async () => {
    app.failures = [down(), down(), down()];
    for (const id of ["E1", "E2"]) expect(await say("ten", id)).toBe(500);
    expect(await told()).toHaveLength(1);
    expect(await say("ten", "E3", { user: "U_OTHER" })).toBe(500);
    expect((await told()).map((one) => one.user)).toStrictEqual([expect.any(String), "U_OTHER"]);
    // the other card's answer is recorded
    expect(await say("ten", "E4", { thread_ts: "999.000", ts: "999.111" })).toBe(200);
    app.failures = [down()];
    await say("ten", "E5");
    expect(await told()).toHaveLength(3);
  });
});
