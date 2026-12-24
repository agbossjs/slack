import { ExecutionError, PauseClosedReason, PauseError } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { FakeTransportApp } from "@agboss/core/testing/contracts";
import { seconds } from "@agboss/core/units";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  slackWebhookListener,
  startSlackSocketMode,
  type SlackWebhookListener,
  type SlackWebhookRequest,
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

// reportChannelInbound (#1612) records on the application's meter; the test takes the reports themselves
interface Inbound {
  readonly channel?: string;
  readonly transport?: string;
  readonly outcome?: string;
  readonly durationSeconds?: number;
}
const reports = vi.hoisted(() => [] as { app: object; report: Inbound }[]);
vi.mock("@agboss/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core")>()),
  reportChannelInbound: (app: object, report: Inbound) => reports.push({ app, report }),
}));

let clock: VirtualClock;
let app: FakeApp;
let listener: SlackWebhookListener;

const SILENT = { warn: () => undefined, error: () => undefined, debug: () => undefined };
const epoch = (): number => Math.floor(clock.now().getTime() / 1000);
const click = (options?: ClickOptions) =>
  signedRequest(formOf(clickPayload(options)), epoch(), "application/x-www-form-urlencoded");
const json = (payload: Record<string, unknown>) => signedRequest(JSON.stringify(payload), epoch());
const outcomes = (): unknown[] => reports.map((one) => one.report.outcome);

function build(extra: Partial<Parameters<typeof slackWebhookListener>[1]> = {}): void {
  listener = slackWebhookListener(app, {
    api: new FakeSlack().api(clock),
    signingSecret: SIGNING_SECRET,
    channelName: CHANNEL_NAME,
    logger: SILENT,
    ...extra,
  });
}

/** Holds every resume until the returned function is called. */
function hold(): () => void {
  let release: () => void = () => undefined;
  app.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return release;
}

beforeEach(() => {
  reports.length = 0;
  clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  app = new FakeApp(new FakeTransportApp(clock));
  build();
});

describe("the inbound metric (#1612) of the webhook: one report per request", () => {
  it("accepted when the pause was resumed, on the application, under the @Channel's name", async () => {
    await listener.handle(click());
    expect(reports).toHaveLength(1);
    expect(reports[0]?.app).toBe(app);
    expect(reports[0]?.report).toStrictEqual({
      channel: CHANNEL_NAME,
      transport: "webhook",
      outcome: "accepted",
      durationSeconds: 0,
    });
  });

  it("a closed pause is a duplicate only when it was closed by an answer; closed otherwise it is ignored", async () => {
    const pause = { pauseId: PAUSE, tenantId: TENANT };
    for (const reason of Object.values(PauseClosedReason)) {
      app.failures = [new PauseError.Closed({ ...pause, reason })];
      await listener.handle(click({ triggerId: reason }));
    }
    expect(Object.values(PauseClosedReason)[0]).toBe(PauseClosedReason.Answered);
    expect(outcomes()).toStrictEqual(["duplicate", ...Array<string>(5).fill("ignored")]);
  });

  it("duplicate for a retry of a payload handled before, whatever its first outcome was", async () => {
    const [answered, refused] = [click(), click({ userId: "U_REFUSED", triggerId: "t2" })];
    // the refusal is remembered too, so it goes first: the pause is still open for it
    expect((await listener.handle(refused)).status).toBe(200);
    expect((await listener.handle(refused)).status).toBe(200);
    await listener.handle(answered);
    await listener.handle(answered);
    expect(outcomes()).toStrictEqual(["unauthorized", "duplicate", "accepted", "duplicate"]);
  });

  it("duplicate for a retry that joins an answer still running, and for a second click on an answered pause", async () => {
    const release = hold();
    const request = click();
    const both = [listener.handle(request), listener.handle(request)];
    await settle();
    expect(reports).toStrictEqual([]);
    release();
    await Promise.all(both);
    await listener.handle(click({ triggerId: "later" }));
    expect(outcomes().sort()).toStrictEqual(["accepted", "duplicate", "duplicate"]);
    expect(app.recorded).toHaveLength(1);
  });

  it("unauthorized for a bad signature, a refused person, a click of another message and one that names nobody", async () => {
    await listener.handle({ ...click(), body: "tampered" });
    await listener.handle(click({ userId: "U_REFUSED" }));
    await listener.handle(click({ ts: "9.9", triggerId: "t2" }));
    await listener.handle(json({ ...clickPayload(), user: undefined }));
    expect(outcomes()).toStrictEqual(Array(4).fill("unauthorized"));
  });

  it("ignored for the URL challenge, another event, an unknown pause and an unreadable reply", async () => {
    await listener.handle(json({ type: "url_verification", challenge: "abc" }));
    await listener.handle(json({ type: "view_submission" }));
    await listener.handle(click({ pauseId: "f".repeat(32) }));
    app.failures = [new PauseError.UninterpretableReply({ message: "?" })];
    await listener.handle(json(replyEvent("hmm")));
    expect(outcomes()).toStrictEqual(Array(4).fill("ignored"));
  });

  it("ignored for a signed body that is no payload, and for one over the cap", async () => {
    expect((await listener.handle(signedRequest("{nope", epoch()))).status).toBe(400);
    build({ maxBodyBytes: 10 });
    expect((await listener.handle(click())).status).toBe(413);
    expect(outcomes()).toStrictEqual(["ignored", "ignored"]);
  });

  it("failed when the answer failed (its retry then counts on its own), and when the secret cannot be read", async () => {
    app.failures = [new Error("store down")];
    const request = click();
    await listener.handle(request);
    await listener.handle(request);
    build({ signingSecret: () => Promise.reject(new Error("vault down")) });
    expect((await listener.handle(click())).status).toBe(500);
    expect(outcomes()).toStrictEqual(["failed", "accepted", "failed"]);
  });

  it("failed for an unconfirmed answer on Slack's last retry, and unauthorized vs ignored for a reply off channel", async () => {
    app.failures = [new ExecutionError.IncompatibleResume({ message: "other build" } as never)];
    const last = signedRequest(JSON.stringify(replyEvent("yes")), epoch(), undefined, {
      "X-Slack-Retry-Num": "3",
    });
    expect((await listener.handle(last)).status).toBe(200);
    const missing = { ...replyEvent("yes", { thread_ts: "5.5" }), event_id: "E-missing" };
    expect((await listener.handle(json(missing))).status).toBe(200);
    const [pause] = app.pauses;
    if (pause === undefined) throw new Error("the application has a pause");
    app.findPauses = () => Promise.resolve({ items: [{ ...pause, channel: "other-channel" }] });
    const other = { ...replyEvent("yes"), event_id: "E-other" };
    expect((await listener.handle(json(other))).status).toBe(200);
    expect(outcomes()).toStrictEqual(["failed", "ignored", "unauthorized"]);
  });

  it("measures from the request's arrival until the answer settled, even past the budget; settled() waits for the report", async () => {
    const release = hold();
    const pending = listener.handle(click());
    await settle();
    await clock.advance(seconds(2.5));
    expect((await pending).status).toBe(503);
    expect(reports).toStrictEqual([]); // not recorded yet: nothing is claimed
    await clock.advance(seconds(1.5));
    release();
    await listener.settled();
    expect(reports.map((one) => one.report)).toMatchObject([
      { outcome: "accepted", durationSeconds: 4 },
    ]);
  });

  it("counts the time before the dispatch too: a slow signing secret", async () => {
    build({
      signingSecret: async () => {
        await clock.advance(seconds(1));
        return SIGNING_SECRET;
      },
    });
    await listener.handle(click());
    expect(reports[0]?.report.durationSeconds).toBe(1);
  });

  it("is never negative when the clock is set back while the request is handled", async () => {
    const times = [new Date("2026-01-05T09:00:00.000Z"), new Date("2026-01-05T08:59:59.000Z")];
    const back = {
      now: () => times.shift() ?? new Date("2026-01-05T08:59:59.000Z"),
      sleep: (delay: Parameters<VirtualClock["sleep"]>[0], signal?: AbortSignal) =>
        clock.sleep(delay, signal),
    };
    build({ clock: back });
    await listener.handle(click());
    expect(reports[0]?.report).toMatchObject({ outcome: "accepted", durationSeconds: 0 });
  });

  it("carries only the four fields: never a payload, a pause, a tenant or a person", async () => {
    await listener.handle(click());
    expect(Object.keys(reports[0]?.report ?? {}).sort()).toStrictEqual([
      "channel",
      "durationSeconds",
      "outcome",
      "transport",
    ]);
  });
});

describe("the inbound metric (#1612) of Socket Mode: one report per envelope", () => {
  it("reports each envelope with the socket transport, one it does not act on as ignored", async () => {
    const sockets = new FakeSockets();
    const handle = startSlackSocketMode(app, {
      api: new FakeSlack().api(clock),
      sockets: sockets.factory,
      channelName: CHANNEL_NAME,
      logger: SILENT,
    });
    await settle();
    const [socket] = sockets.opened;
    socket?.hello();
    await settle();
    const release = hold();
    socket?.receive({ envelope_id: "e1", type: "interactive", payload: clickPayload() });
    socket?.receive({ envelope_id: "e2", type: "interactive", payload: clickPayload() });
    socket?.receive({ envelope_id: "e3", type: "slash_commands", payload: clickPayload() });
    socket?.receive({ envelope_id: "e4", type: "interactive" });
    await settle();
    await clock.advance(seconds(3));
    release();
    await handle.stop();
    const report = { channel: CHANNEL_NAME, transport: "socket" };
    expect(reports.map((one) => one.report)).toStrictEqual([
      { ...report, outcome: "ignored", durationSeconds: 0 },
      { ...report, outcome: "ignored", durationSeconds: 0 },
      { ...report, outcome: "accepted", durationSeconds: 3 },
      { ...report, outcome: "duplicate", durationSeconds: 3 },
    ]);
    expect(app.seen).toHaveLength(1);
    expect(app.seen[0]?.options).not.toHaveProperty("traceContext");
  });
});

describe("the caller's trace context (#1611)", () => {
  const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const resumedWith = async (extra: SlackWebhookRequest["headers"]) => {
    const request = click();
    await listener.handle({ ...request, headers: { ...request.headers, ...extra } });
    return app.seen[0]?.options;
  };
  const plain = { tenantId: TENANT, actor: { id: "U_APPROVER", orgId: "T_ACME" } };

  it("continues the trace of the request's traceparent and tracestate, whatever their case", async () => {
    expect(await resumedWith({ TraceParent: TRACEPARENT, tracestate: "vendor=a" })).toStrictEqual({
      ...plain,
      traceContext: { traceparent: TRACEPARENT, tracestate: "vendor=a" },
    });
  });

  it.each([
    ["no tracestate", {}],
    ["an empty one", { tracestate: "" }],
  ])("takes a traceparent with %s", async (_name, extra) => {
    expect(await resumedWith({ traceparent: TRACEPARENT, ...extra })).toStrictEqual({
      ...plain,
      traceContext: { traceparent: TRACEPARENT },
    });
  });

  it("hands over a malformed one as it came: the core ignores it", async () => {
    expect(await resumedWith({ traceparent: "garbage" })).toMatchObject({
      traceContext: { traceparent: "garbage" },
    });
  });

  it.each([
    ["none", {}],
    ["an empty one", { traceparent: "", tracestate: "x=1" }],
  ])("gives the resume no traceContext when the request has %s", async (_name, extra) => {
    expect(await resumedWith(extra)).toStrictEqual(plain);
  });
});
