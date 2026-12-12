import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { beforeEach, describe, expect, it } from "vitest";
import { startSlackSocketMode, type SlackSocketModeHandle } from "../src/index.js";
import { CHANNEL_NAME, FakeApp, PAUSE, TENANT } from "./support/fake-app.js";
import { APP_TOKEN, FakeSlack } from "./support/fake-slack.js";
import { FakeSockets, settle } from "./support/fake-socket.js";
import { clickPayload, replyEvent, type ClickOptions } from "./support/signed.js";

let clock: VirtualClock;
let slack: FakeSlack;
let app: FakeApp;
let sockets: FakeSockets;
let warned: string[];
let handles: SlackSocketModeHandle[];

const start = (): SlackSocketModeHandle => {
  const handle = startSlackSocketMode(app, {
    api: slack.api(clock),
    clock,
    sockets: sockets.factory,
    channelName: CHANNEL_NAME,
    logger: { warn: (code) => warned.push(code) },
  });
  handles.push(handle);
  return handle;
};

const interactive = (id: string, options?: ClickOptions, extra: Record<string, unknown> = {}) => ({
  envelope_id: id,
  type: "interactive",
  payload: clickPayload(options),
  ...extra,
});

/** Starts a listener and brings its first socket up. */
async function up(): Promise<{
  handle: SlackSocketModeHandle;
  socket: (typeof sockets.opened)[number];
}> {
  const handle = start();
  await settle();
  const socket = sockets.opened[0];
  if (socket === undefined) throw new Error("no socket opened");
  socket.hello();
  await settle();
  return { handle, socket };
}

beforeEach(() => {
  clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  slack = new FakeSlack();
  app = new FakeApp();
  sockets = new FakeSockets();
  warned = [];
  handles = [];
});

describe("Socket Mode", () => {
  it("opens the connection with the app token, over wss, with no inbound port", async () => {
    const { handle } = await up();
    expect(slack.callsTo("apps.connections.open")[0]?.authorization).toBe(`Bearer ${APP_TOKEN}`);
    expect(sockets.opened.map((one) => one.url)).toStrictEqual([slack.socketUrl]);
    await handle.stop();
  });

  it("acknowledges an envelope at once, while app.resume is still settling, then resumes as the verified actor", async () => {
    let release: () => void = () => undefined;
    app.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { handle, socket } = await up();
    socket.receive(interactive("env-1"));
    await settle();
    expect(socket.sent).toStrictEqual([{ envelope_id: "env-1" }]);
    expect(app.seen).toHaveLength(1);
    expect(app.recorded).toHaveLength(0);
    release();
    await handle.stop();
    expect(app.seen[0]).toStrictEqual({
      request: { pauseId: PAUSE, decision: { approved: true } },
      options: { tenantId: TENANT, actor: { id: "U_APPROVER", orgId: "T_ACME" } },
    });
    expect(app.recorded).toHaveLength(1);
  });

  it("routes a threaded reply of an events_api envelope to app.resume", async () => {
    const { handle, socket } = await up();
    socket.receive({ envelope_id: "env-2", type: "events_api", payload: replyEvent("looks fine") });
    await handle.stop();
    expect(socket.sent).toStrictEqual([{ envelope_id: "env-2" }]);
    expect(app.seen[0]?.request).toStrictEqual({ pauseId: PAUSE, reply: "looks fine" });
  });

  it("acknowledges what it does not act on, and acts on nothing without an envelope id", async () => {
    const { handle, socket } = await up();
    socket.receive({ envelope_id: "env-3", type: "slash_commands", payload: { command: "/x" } });
    socket.receive({ type: "interactive", payload: clickPayload() });
    socket.receive({ envelope_id: "env-4", type: "interactive" });
    await handle.stop();
    expect(socket.sent).toStrictEqual([{ envelope_id: "env-3" }, { envelope_id: "env-4" }]);
    expect(app.seen).toStrictEqual([]);
  });

  it("answers a Slack redelivery (retry_attempt, new envelope id) once, acknowledging both", async () => {
    const { handle, socket } = await up();
    socket.receive(interactive("env-5"));
    socket.receive(interactive("env-5b", undefined, { retry_attempt: 1, retry_reason: "timeout" }));
    await handle.stop();
    expect(socket.sent).toStrictEqual([{ envelope_id: "env-5" }, { envelope_id: "env-5b" }]);
    expect(app.seen).toHaveLength(1);
  });

  it("refuses a forged click (another pause's id on this message) even though it acknowledges it", async () => {
    const { handle, socket } = await up();
    socket.receive(interactive("env-6", { pauseId: "f".repeat(32) }));
    socket.receive(interactive("env-7", { ts: "9.9", triggerId: "t7" }));
    await handle.stop();
    expect(app.seen).toStrictEqual([]);
    expect(socket.sent).toHaveLength(2);
  });

  it("two listeners on one application: both see the click, the core records one answer, neither fails", async () => {
    const first = start();
    const second = start();
    await settle();
    const [a, b] = sockets.opened;
    a?.hello();
    b?.hello();
    await settle();
    a?.receive(interactive("env-a"));
    b?.receive(interactive("env-b"));
    await Promise.all([first.stop(), second.stop()]);
    expect(app.seen).toHaveLength(2);
    expect(app.recorded).toHaveLength(1);
    expect(warned).toStrictEqual([]);
  });
});

describe("Socket Mode connection", () => {
  it("reconnects after the socket drops, with a growing pause while Slack refuses", async () => {
    const { handle, socket } = await up();
    slack.scripted.set("apps.connections.open", [
      { status: 200, body: { ok: false, error: "ratelimited" } },
      { status: 200, body: { ok: false, error: "ratelimited" } },
    ]);
    socket.drop();
    await settle();
    expect(slack.callsTo("apps.connections.open")).toHaveLength(2);
    await clock.advance(seconds(1));
    await settle();
    expect(slack.callsTo("apps.connections.open")).toHaveLength(3);
    await clock.advance(seconds(1));
    await settle();
    expect(slack.callsTo("apps.connections.open")).toHaveLength(3);
    await clock.advance(seconds(1));
    await settle();
    expect(slack.callsTo("apps.connections.open")).toHaveLength(4);
    sockets.opened[1]?.hello();
    await settle();
    sockets.opened[1]?.receive(interactive("env-8"));
    await handle.stop();
    expect(app.recorded).toHaveLength(1);
    expect(warned).toContain("slack.socket-connect-failed");
  });

  it("opens the replacement before it closes the old socket on refresh_requested", async () => {
    const { handle, socket: old } = await up();
    old.receive({ type: "disconnect", reason: "refresh_requested" });
    await settle();
    expect(sockets.opened).toHaveLength(2);
    expect(old.closed).toBe(false);
    old.receive(interactive("env-old"));
    await settle();
    expect(old.sent).toStrictEqual([{ envelope_id: "env-old" }]);
    sockets.opened[1]?.hello();
    await settle();
    expect(old.closed).toBe(true);
    sockets.opened[1]?.receive(interactive("env-new", { triggerId: "t-new" }));
    await handle.stop();
    expect(sockets.opened[1]?.sent).toStrictEqual([{ envelope_id: "env-new" }]);
    expect(sockets.opened.every((one) => one.closed)).toBe(true);
  });

  it("falls back to a fresh connection when the refresh cannot be made and the old socket then closes", async () => {
    const { handle, socket: old } = await up();
    slack.scripted.set("apps.connections.open", [
      { status: 200, body: { ok: false, error: "ratelimited" } },
    ]);
    old.receive({ type: "disconnect", reason: "refresh_requested" });
    await settle();
    expect(warned).toContain("slack.socket-refresh-failed");
    old.drop();
    await settle();
    await clock.advance(seconds(1));
    await settle();
    expect(sockets.opened).toHaveLength(2);
    await handle.stop();
  });

  it("lets a warning pass and reconnects on any other disconnect once the socket closes", async () => {
    const { handle, socket } = await up();
    socket.receive({ type: "disconnect", reason: "warning" });
    await settle();
    expect(sockets.opened).toHaveLength(1);
    socket.drop();
    await settle();
    expect(sockets.opened).toHaveLength(2);
    await handle.stop();
  });

  it("gives up on a socket that never says hello and tries again", async () => {
    const handle = start();
    await settle();
    await clock.advance(seconds(10));
    await settle();
    expect(sockets.opened[0]?.closed).toBe(true);
    await clock.advance(seconds(1));
    await settle();
    expect(sockets.opened).toHaveLength(2);
    await handle.stop();
  });
});

describe("stop()", () => {
  it("closes every socket, waits for the answers in flight, and leaves no timer to open another", async () => {
    let release: () => void = () => undefined;
    app.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { handle, socket } = await up();
    socket.receive(interactive("env-9"));
    await settle();
    let stopped = false;
    const stopping = handle.stop().then(() => {
      stopped = true;
    });
    await settle();
    expect(socket.closed).toBe(true);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(app.recorded).toHaveLength(1);
    await clock.advance(seconds(120));
    await settle();
    expect(sockets.opened).toHaveLength(1);
  });

  it("stops while still connecting, and while backing off after a failure", async () => {
    const connecting = start();
    await settle();
    await connecting.stop();
    expect(sockets.opened.every((one) => one.closed)).toBe(true);
    slack.scripted.set("apps.connections.open", [
      { status: 200, body: { ok: false, error: "ratelimited" } },
    ]);
    const backing = start();
    await settle();
    await backing.stop();
    await clock.advance(seconds(60));
    await settle();
    expect(slack.callsTo("apps.connections.open")).toHaveLength(2);
  });

  it("does not act on an envelope that arrives after stop, so Slack redelivers it", async () => {
    const { handle, socket } = await up();
    await handle.stop();
    socket.receive(interactive("env-late"));
    expect(socket.sent).toStrictEqual([]);
    expect(app.seen).toStrictEqual([]);
  });

  it("a stop with two sockets open (a refresh in progress) closes both", async () => {
    const { handle, socket } = await up();
    socket.receive({ type: "disconnect", reason: "refresh_requested" });
    await settle();
    await handle.stop();
    expect(sockets.opened).toHaveLength(2);
    expect(sockets.opened.every((one) => one.closed)).toBe(true);
  });
});
