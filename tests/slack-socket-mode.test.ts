import { VirtualClock } from "@agboss/core/testing";
import { FakeTransportApp } from "@agboss/core/testing/contracts";
import { seconds } from "@agboss/core/units";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { startSlackSocketMode, type SlackSocketModeHandle } from "../src/index.js";
import { CHANNEL_NAME, FakeApp, PAUSE, TENANT } from "./support/fake-app.js";
import { APP_TOKEN, FakeSlack } from "./support/fake-slack.js";
import { FakeSockets, settle } from "./support/fake-socket.js";
import { WatchedClock } from "./support/watched-clock.js";
import { SocketConnection } from "../src/socket/socket-connection.js";
import { FakeSocket } from "./support/fake-socket.js";
import { platformWebSocket } from "../src/socket/slack-websocket.js";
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
    channelName: CHANNEL_NAME,
    sockets: sockets.factory,
    logger: { warn: (code) => warned.push(code), error: () => undefined, debug: () => undefined },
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
  app = new FakeApp(new FakeTransportApp(clock));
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

  it("acknowledges an envelope once its answer is recorded, not before, as the verified actor", async () => {
    let release: () => void = () => undefined;
    app.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { handle, socket } = await up();
    socket.receive(interactive("env-1"));
    await settle();
    expect(socket.sent).toStrictEqual([]);
    expect(app.seen).toHaveLength(1);
    release();
    await settle();
    expect(socket.sent).toStrictEqual([{ envelope_id: "env-1" }]);
    await handle.stop();
    expect(app.seen[0]).toStrictEqual({
      request: { pauseId: PAUSE, decision: { approved: true } },
      options: { tenantId: TENANT, actor: { id: "U_APPROVER", orgId: "T_ACME" } },
    });
    expect(app.recorded).toHaveLength(1);
  });

  it("routes a threaded reply of an events_api envelope to the application", async () => {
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
  it("lets the answers in flight be recorded and acknowledged, closes every socket, and leaves no timer to open another", async () => {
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
    expect(stopped).toBe(false);
    socket.receive(interactive("env-10", { triggerId: "t10" })); // taken by nobody: Slack sends it again
    release();
    await stopping;
    expect(socket.closed).toBe(true);
    expect(socket.sent).toStrictEqual([{ envelope_id: "env-9" }]);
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
    await settle();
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

const frames = (socket: { sent: Record<string, unknown>[] }): string[] =>
  socket.sent.map((one) => String(one.envelope_id));

describe("Socket Mode frames", () => {
  it("ignores frames that are not JSON objects with a type, and a disconnect of no reason", async () => {
    const { handle, socket } = await up();
    socket.receiveRaw(new Uint8Array([1, 2, 3]));
    socket.receiveRaw("not json");
    socket.receiveRaw("[1]");
    socket.receive({ envelope_id: "e-no-type" });
    socket.receive({ type: "disconnect" });
    socket.receive({ type: "disconnect", reason: "" });
    await settle();
    expect(socket.sent).toStrictEqual([]);
    expect(sockets.opened).toHaveLength(1);
    await handle.stop();
  });

  it("a hello after the first is harmless", async () => {
    const { handle, socket } = await up();
    socket.hello();
    await settle();
    expect(sockets.opened).toHaveLength(1);
    await handle.stop();
  });

  it("does not acknowledge on a socket that has closed", async () => {
    const { handle, socket } = await up();
    socket.drop();
    socket.receive(interactive("env-after-close"));
    await settle();
    expect(socket.sent).toStrictEqual([]);
    await handle.stop();
  });

  it("closes a socket once, however many times it is told and whoever closed it: one reconnect", async () => {
    const { handle, socket } = await up();
    socket.drop();
    socket.drop();
    socket.fail();
    await settle();
    await clock.advance(seconds(60));
    await settle();
    expect(sockets.opened).toHaveLength(2);
    expect(socket.closeCalls).toBe(0);
    sockets.opened[1]?.hello();
    await settle();
    await handle.stop();
    expect(sockets.opened[1]?.closeCalls).toBe(1);
  });

  it("reconnects when the socket fails, not only when it closes", async () => {
    const { handle, socket } = await up();
    socket.fail();
    await settle();
    expect(sockets.opened).toHaveLength(2);
    await handle.stop();
  });
});

describe("Socket Mode backoff and hello", () => {
  it("a socket that drops before hello is retried after 1 s, then the pauses double and stop at 30 s", async () => {
    const failures = Array.from({ length: 8 }, () => ({
      status: 200,
      body: { ok: false, error: "ratelimited" },
    }));
    slack.scripted.set("apps.connections.open", failures);
    const handle = start();
    const attempts = (): number => slack.callsTo("apps.connections.open").length;
    await settle();
    expect(attempts()).toBe(1);
    const waits: number[] = [];
    for (const wait of [1, 2, 4, 8, 16, 30, 30]) {
      await clock.advance((seconds(wait) - 1) as ReturnType<typeof seconds>);
      await settle();
      const before = attempts();
      await clock.advance(1 as ReturnType<typeof seconds>);
      await settle();
      waits.push(attempts() - before);
    }
    expect(waits).toStrictEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(warned.filter((one) => one === "slack.socket-connect-failed")).toHaveLength(8);
    await handle.stop();
  });

  it("logs the attempt number of each failure", async () => {
    const facts: unknown[] = [];
    slack.scripted.set("apps.connections.open", [
      { status: 200, body: { ok: false, error: "x" } },
      { status: 200, body: { ok: false, error: "x" } },
    ]);
    const handle = startSlackSocketMode(app, {
      api: slack.api(clock),
      channelName: CHANNEL_NAME,
      clock,
      sockets: sockets.factory,
      logger: {
        warn: (_code, fact) => facts.push(fact),
        error: () => undefined,
        debug: () => undefined,
      },
    });
    await settle();
    await clock.advance(seconds(1));
    await settle();
    expect(facts).toStrictEqual([
      { attempt: 1, reason: "SlackApiError" },
      { attempt: 2, reason: "SlackApiError" },
    ]);
    await handle.stop();
  });

  it("drops before hello, retries, and works once the retry says hello", async () => {
    const handle = start();
    await settle();
    sockets.opened[0]?.drop();
    await settle();
    await clock.advance(seconds(1));
    await settle();
    sockets.opened[1]?.hello();
    await settle();
    sockets.opened[1]?.receive(interactive("env-retry"));
    await handle.stop();
    expect(app.recorded).toHaveLength(1);
    expect(warned).toContain("slack.socket-connect-failed");
  });

  it("a hello just inside the 10 s window keeps the connection, and no timer fires later", async () => {
    const handle = start();
    await settle();
    await clock.advance(seconds(9.9));
    sockets.opened[0]?.hello();
    await settle();
    await clock.advance(seconds(60));
    await settle();
    expect(sockets.opened).toHaveLength(1);
    expect(sockets.opened[0]?.closed).toBe(false);
    expect(warned).toStrictEqual([]);
    await handle.stop();
  });

  it("a socket silent for 10 s is closed and replaced after a 1 s pause", async () => {
    const handle = start();
    await settle();
    await clock.advance(seconds(9.9));
    expect(sockets.opened[0]?.closed).toBe(false);
    await clock.advance(seconds(0.1));
    await settle();
    expect(sockets.opened[0]?.closed).toBe(true);
    expect(sockets.opened).toHaveLength(1);
    await clock.advance(seconds(1));
    await settle();
    expect(sockets.opened).toHaveLength(2);
    await handle.stop();
  });
});

describe("Socket Mode refresh and stop edges", () => {
  it("a refresh asked twice at once opens one replacement", async () => {
    const { handle, socket } = await up();
    socket.receive({ type: "disconnect", reason: "refresh_requested" });
    socket.receive({ type: "disconnect", reason: "refresh_requested" });
    await settle();
    expect(sockets.opened).toHaveLength(2);
    sockets.opened[1]?.hello();
    await settle();
    expect(socket.closeCalls).toBe(1);
    await handle.stop();
  });

  it("a refresh asked by a socket that was already replaced is ignored", async () => {
    const { handle, socket: old } = await up();
    old.receive({ type: "disconnect", reason: "refresh_requested" });
    await settle();
    sockets.opened[1]?.hello();
    await settle();
    old.receive({ type: "disconnect", reason: "refresh_requested" });
    await settle();
    expect(sockets.opened).toHaveLength(2);
    await handle.stop();
  });

  it("a refresh of another reason than refresh_requested opens nothing", async () => {
    const { handle, socket } = await up();
    socket.receive({ type: "disconnect", reason: "link_disabled" });
    await settle();
    expect(sockets.opened).toHaveLength(1);
    await handle.stop();
  });

  it("the old socket dropping while its replacement is connecting does not start a second connection", async () => {
    const { handle, socket: old } = await up();
    old.receive({ type: "disconnect", reason: "refresh_requested" });
    await settle();
    old.drop();
    await settle();
    await clock.advance(seconds(5));
    await settle();
    expect(sockets.opened).toHaveLength(2);
    sockets.opened[1]?.hello();
    await settle();
    sockets.opened[1]?.receive(interactive("env-after-refresh"));
    await handle.stop();
    expect(sockets.opened[1]?.sent).toStrictEqual([{ envelope_id: "env-after-refresh" }]);
  });

  it("a replacement that fails after the old socket dropped leads to a fresh connection", async () => {
    const { handle, socket: old } = await up();
    slack.scripted.set("apps.connections.open", [{ status: 200, body: { ok: false, error: "x" } }]);
    old.receive({ type: "disconnect", reason: "refresh_requested" });
    await settle();
    old.drop();
    await settle();
    await clock.advance(seconds(1));
    await settle();
    expect(sockets.opened).toHaveLength(2);
    expect(warned).toContain("slack.socket-refresh-failed");
    await handle.stop();
  });

  it("a failed refresh leaves the old socket serving, with no extra connection", async () => {
    const { handle, socket: old } = await up();
    slack.scripted.set("apps.connections.open", [{ status: 200, body: { ok: false, error: "x" } }]);
    old.receive({ type: "disconnect", reason: "refresh_requested" });
    await settle();
    await clock.advance(seconds(60));
    await settle();
    expect(sockets.opened).toHaveLength(1);
    expect(old.closed).toBe(false);
    old.receive(interactive("env-still"));
    await handle.stop();
    expect(old.sent).toStrictEqual([{ envelope_id: "env-still" }]);
  });

  it("a drop after stop starts nothing", async () => {
    const { handle, socket } = await up();
    await handle.stop();
    socket.drop();
    await settle();
    await clock.advance(seconds(60));
    await settle();
    expect(sockets.opened).toHaveLength(1);
    expect(slack.callsTo("apps.connections.open")).toHaveLength(1);
  });

  it("stop while Slack is still answering apps.connections.open opens no socket at all", async () => {
    let open: () => void = () => undefined;
    slack.gates.set(
      "apps.connections.open",
      new Promise<void>((resolve) => {
        open = resolve;
      }),
    );
    const handle = start();
    await settle();
    const stopping = handle.stop();
    open();
    await stopping;
    expect(sockets.opened).toStrictEqual([]);
  });

  it("stop waits for a replacement that is still connecting, and closes it", async () => {
    const { handle, socket } = await up();
    socket.receive({ type: "disconnect", reason: "refresh_requested" });
    await settle();
    await handle.stop();
    expect(sockets.opened.every((one) => one.closed)).toBe(true);
    expect(frames(socket)).toStrictEqual([]);
  });
});

describe("the platform WebSocket", () => {
  it("is Node's global WebSocket, opened on the URL it is given", async () => {
    const made: string[] = [];
    vi.stubGlobal("WebSocket", function stub(url: string) {
      made.push(url);
    });
    const socket = platformWebSocket("wss://example.test/x");
    vi.unstubAllGlobals();
    expect(made).toStrictEqual(["wss://example.test/x"]);
    expect(socket).toBeDefined();
  });
});

describe("Socket Mode takes the application's clock and logger unless it is given its own", () => {
  it("reconnects on the application's clock and logs a failed connect to the application's Logger", async () => {
    slack.scripted.set("apps.connections.open", [
      { status: 200, body: { ok: false, error: "invalid_auth" } },
    ]);
    const handle = startSlackSocketMode(app, {
      api: slack.api(clock),
      channelName: CHANNEL_NAME,
      sockets: sockets.factory,
    });
    await settle();
    expect(app.logged).toStrictEqual([
      {
        level: "warn",
        code: "slack.socket-connect-failed",
        message: "slack.socket-connect-failed attempt=1 reason=SlackApiError",
        time: clock.now(),
      },
    ]);
    expect(sockets.opened).toHaveLength(0);
    await clock.advance(seconds(1));
    await settle();
    expect(sockets.opened).toHaveLength(1);
    await handle.stop();
  });

  it("an application clock that is pinned is overridden by the clock of the options", async () => {
    const pinned = new VirtualClock(new Date("2020-01-01T00:00:00.000Z"));
    const pinnedApp = new FakeApp(new FakeTransportApp(pinned));
    slack.scripted.set("apps.connections.open", [
      { status: 200, body: { ok: false, error: "invalid_auth" } },
    ]);
    const handle = startSlackSocketMode(pinnedApp, {
      api: slack.api(clock),
      channelName: CHANNEL_NAME,
      clock,
      sockets: sockets.factory,
    });
    await settle();
    expect(pinnedApp.logged[0]?.time).toStrictEqual(clock.now());
    await handle.stop();
  });
});

describe("Socket Mode leaves nothing behind", () => {
  const watched = (): WatchedClock => new WatchedClock(clock);

  it("a hello cancels the hello timer, and a timeout and a stop leave no sleep", async () => {
    const spy = watched();
    const handle = startSlackSocketMode(app, {
      api: slack.api(spy),
      channelName: CHANNEL_NAME,
      clock: spy,
      sockets: sockets.factory,
    });
    await settle();
    expect(spy.pending).toBe(1);
    sockets.opened[0]?.hello();
    await settle();
    expect(spy.pending).toBe(0);
    await handle.stop();
    expect(spy.pending).toBe(0);
  });

  it("a hello timeout is logged as such and its backoff sleep is stopped by stop()", async () => {
    const spy = watched();
    const reasons: unknown[] = [];
    const handle = startSlackSocketMode(app, {
      api: slack.api(spy),
      channelName: CHANNEL_NAME,
      clock: spy,
      sockets: sockets.factory,
      logger: {
        warn: (_code, fact) => reasons.push(fact),
        error: () => undefined,
        debug: () => undefined,
      },
    });
    await settle();
    await clock.advance(seconds(10));
    await settle();
    expect(reasons).toStrictEqual([{ attempt: 1, reason: "SocketHelloTimeoutError" }]);
    expect(spy.pending).toBe(1);
    await handle.stop();
    expect(spy.pending).toBe(0);
  });

  it("stop waits for a connection that Slack is still opening", async () => {
    let open: () => void = () => undefined;
    slack.gates.set(
      "apps.connections.open",
      new Promise<void>((resolve) => {
        open = resolve;
      }),
    );
    const facts: unknown[] = [];
    const handle = startSlackSocketMode(app, {
      api: slack.api(clock),
      channelName: CHANNEL_NAME,
      clock,
      sockets: sockets.factory,
      logger: {
        warn: (_code, fact) => facts.push(fact),
        error: () => undefined,
        debug: () => undefined,
      },
    });
    await settle();
    let stopped = false;
    const stopping = handle.stop().then(() => {
      stopped = true;
    });
    await settle();
    expect(stopped).toBe(false);
    open();
    await stopping;
    expect(stopped).toBe(true);
    expect(facts).toStrictEqual([{ attempt: 1, reason: "SocketStoppingError" }]);
    expect(sockets.opened).toStrictEqual([]);
  });

  it("a replacement that fails while the old socket has dropped is replaced by a fresh connection", async () => {
    const { handle, socket: old } = await up();
    let release: () => void = () => undefined;
    slack.gates.set(
      "apps.connections.open",
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    slack.scripted.set("apps.connections.open", [{ status: 200, body: { ok: false, error: "x" } }]);
    old.receive({ type: "disconnect", reason: "refresh_requested" });
    await settle();
    old.drop();
    await settle();
    release();
    await settle();
    await clock.advance(seconds(1));
    await settle();
    expect(slack.callsTo("apps.connections.open")).toHaveLength(3);
    expect(sockets.opened).toHaveLength(2);
    await handle.stop();
  });
});

describe("SocketConnection", () => {
  const make = () => {
    const events: string[] = [];
    const socket = new FakeSocket("wss://x");
    const connection = new SocketConnection(socket, {
      onEnvelope: (_c, envelope) => events.push(`env:${envelope.id}:${envelope.type}`),
      onDisconnect: (_c, reason) => events.push(`disconnect:${String(reason)}`),
      onClosed: () => events.push("closed"),
    });
    return { events, socket, connection };
  };

  it("reports a close once, whoever closes it, and fails ready with a typed error", async () => {
    const { events, socket, connection } = make();
    socket.drop();
    socket.fail();
    connection.close();
    expect(events).toStrictEqual(["closed"]);
    expect(socket.closeCalls).toBe(0);
    await expect(connection.ready).rejects.toMatchObject({ name: "SocketClosedError" });
  });

  it("closing it closes the socket once and reports once", () => {
    const { events, socket, connection } = make();
    connection.close();
    connection.close();
    expect(socket.closeCalls).toBe(1);
    expect(events).toStrictEqual(["closed"]);
  });

  it("acknowledges until it is closed", () => {
    const { socket, connection } = make();
    connection.ack("e1");
    connection.close();
    connection.ack("e2");
    expect(socket.sent).toStrictEqual([{ envelope_id: "e1" }]);
  });

  it("reads a text frame only: a value that merely prints as JSON is not a frame", async () => {
    const { events, socket } = make();
    socket.receiveRaw({ toString: () => '{"envelope_id":"e1","type":"interactive"}' });
    socket.receiveRaw({ toString: () => '{"type":"hello"}' });
    expect(events).toStrictEqual([]);
    const probe = Promise.race([
      make().connection.ready.then(() => "ready"),
      Promise.resolve("pending"),
    ]);
    expect(await probe).toBe("pending");
  });

  it("routes an envelope with its payload, and a disconnect with its reason", () => {
    const { events, socket } = make();
    socket.receive({ envelope_id: "e1", type: "events_api", payload: { a: 1 } });
    socket.receive({ type: "disconnect", reason: "warning" });
    socket.receive({ type: "disconnect" });
    expect(events).toStrictEqual([
      "env:e1:events_api",
      "disconnect:warning",
      "disconnect:undefined",
    ]);
  });
});
