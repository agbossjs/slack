import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { SlackApiClient, SlackApiError } from "../src/index.js";
import { APP_TOKEN, BOT_TOKEN, FakeSlack } from "./support/fake-slack.js";
import { settle } from "./support/fake-socket.js";

const clock = () => new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
const message = { channel: "C1", text: "hi", blocks: [] };

describe("SlackApiClient", () => {
  it("posts with the bot token and returns where the message landed", async () => {
    const slack = new FakeSlack();
    const ref = await slack.api(clock()).postMessage(message);
    expect(ref).toStrictEqual({ channel: "C1", ts: "111.222" });
    expect(slack.calls[0]?.authorization).toBe(`Bearer ${BOT_TOKEN}`);
  });

  it("opens a Socket Mode URL with the app token and refuses a URL that is not wss", async () => {
    const slack = new FakeSlack();
    expect(await slack.api(clock()).openSocketUrl()).toBe(slack.socketUrl);
    expect(slack.calls[0]?.authorization).toBe(`Bearer ${APP_TOKEN}`);
    slack.socketUrl = "ws://insecure.test/";
    await expect(slack.api(clock()).openSocketUrl()).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("reads a rotating token each time", async () => {
    const slack = new FakeSlack();
    let token = "xoxb-one";
    const api = new SlackApiClient({ botToken: () => token, clock: clock(), fetch: slack.fetch });
    await api.postMessage(message);
    token = "xoxb-two";
    await api.postMessage(message);
    expect(slack.calls.map((call) => call.authorization)).toStrictEqual([
      "Bearer xoxb-one",
      "Bearer xoxb-two",
    ]);
  });

  it("fails closed on an empty token and on a missing app token", async () => {
    const slack = new FakeSlack();
    const empty = new SlackApiClient({ botToken: () => "", clock: clock(), fetch: slack.fetch });
    await expect(empty.postMessage(message)).rejects.toThrow(/token/);
    const noApp = new SlackApiClient({ botToken: BOT_TOKEN, clock: clock(), fetch: slack.fetch });
    await expect(noApp.openSocketUrl()).rejects.toMatchObject({ code: "no_app_token" });
    expect(slack.calls).toStrictEqual([]);
  });

  it("raises Slack's error code and leaks neither token nor body", async () => {
    const slack = new FakeSlack();
    slack.scripted.set("chat.postMessage", [
      { status: 200, body: { ok: false, error: "channel_not_found" } },
    ]);
    const failure = await slack
      .api(clock())
      .postMessage({ ...message, text: "secret refund" })
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(SlackApiError);
    expect((failure as SlackApiError).code).toBe("channel_not_found");
    const shown = `${String(failure)} ${JSON.stringify(failure)}`;
    expect(shown).not.toContain(BOT_TOKEN);
    expect(shown).not.toContain("secret refund");
  });

  it("raises http_<status> for a non-200 answer", async () => {
    const slack = new FakeSlack();
    slack.scripted.set("chat.update", [{ status: 502 }]);
    await expect(
      slack.api(clock()).updateMessage({ channel: "C1", ts: "1.2" }, { text: "x", blocks: [] }),
    ).rejects.toMatchObject({ code: "http_502" });
  });

  it("waits out a 429 Retry-After on the runtime clock, then retries", async () => {
    const slack = new FakeSlack();
    const virtual = clock();
    slack.scripted.set("chat.postMessage", [{ status: 429, headers: { "retry-after": "7" } }]);
    let done = false;
    const posting = slack
      .api(virtual)
      .postMessage(message)
      .then((ref) => {
        done = true;
        return ref;
      });
    await settle();
    expect(slack.callsTo("chat.postMessage")).toHaveLength(1);
    await virtual.advance(seconds(6));
    await settle();
    expect(done).toBe(false);
    await virtual.advance(seconds(1));
    expect(await posting).toStrictEqual({ channel: "C1", ts: "111.222" });
    expect(slack.callsTo("chat.postMessage")).toHaveLength(2);
  });

  it("gives up after its retry budget and bounds an absurd Retry-After", async () => {
    const slack = new FakeSlack();
    const virtual = clock();
    const limited = Array.from({ length: 4 }, () => ({
      status: 429,
      headers: { "retry-after": "86400" },
    }));
    slack.scripted.set("chat.postMessage", limited);
    const posting = slack
      .api(virtual)
      .postMessage(message)
      .catch((e: unknown) => e);
    for (let i = 0; i < 4; i += 1) {
      await settle();
      await virtual.advance(seconds(60));
    }
    expect(await posting).toMatchObject({ code: "http_429" });
    expect(slack.callsTo("chat.postMessage")).toHaveLength(4);
  });
});

const stubClock = (delays: number[]) => ({
  now: () => new Date("2026-01-05T09:00:00.000Z"),
  sleep: (delay: number, signal?: AbortSignal) => {
    // a sleep with a signal is a call's own time limit, not a wait between two calls
    if (signal !== undefined) return new Promise<void>(() => undefined);
    delays.push(delay);
    return Promise.resolve();
  },
});

describe("SlackApiClient requests", () => {
  it("posts JSON with the channel, text and blocks, and adds thread_ts only for a reply", async () => {
    const slack = new FakeSlack();
    const api = slack.api(clock());
    await api.postMessage({ channel: "C1", text: "t", blocks: [{ type: "divider" }] });
    await api.postMessage({ channel: "C1", text: "t", blocks: [], threadTs: "1.5" });
    expect(slack.calls[0]?.body).toStrictEqual({
      channel: "C1",
      text: "t",
      blocks: [{ type: "divider" }],
    });
    expect(slack.calls[1]?.body).toStrictEqual({
      channel: "C1",
      text: "t",
      blocks: [],
      thread_ts: "1.5",
    });
  });

  it("calls POST <base>/<method> with a JSON content type, on slack.com by default", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const spyFetch: typeof fetch = (input, init) => {
      seen.push({ url: typeof input === "string" ? input : "", init });
      return Promise.resolve(Response.json({ ok: true, channel: "C1", ts: "1.2" }));
    };
    await new SlackApiClient({ botToken: "t", clock: clock(), fetch: spyFetch }).postMessage(
      message,
    );
    await new SlackApiClient({
      botToken: "t",
      clock: clock(),
      fetch: spyFetch,
      baseUrl: "https://proxy.test/slack",
    }).postMessage(message);
    expect(seen.map((one) => one.url)).toStrictEqual([
      "https://slack.com/api/chat.postMessage",
      "https://proxy.test/slack/chat.postMessage",
    ]);
    expect(seen[0]?.init?.method).toBe("POST");
    expect(new Headers(seen[0]?.init?.headers).get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
  });

  it("updates a message with its channel and ts", async () => {
    const slack = new FakeSlack();
    await slack.api(clock()).updateMessage({ channel: "C1", ts: "1.2" }, { text: "x", blocks: [] });
    expect(slack.calls[0]).toMatchObject({
      method: "chat.update",
      body: { channel: "C1", ts: "1.2", text: "x", blocks: [] },
      authorization: `Bearer ${BOT_TOKEN}`,
    });
  });
});

describe("SlackApiClient answers", () => {
  const post = (slack: FakeSlack) => slack.api(clock()).postMessage(message);

  it.each([
    ["no ts", { ok: true, channel: "C1" }],
    ["no channel", { ok: true, ts: "1.2" }],
    ["neither", { ok: true }],
  ])("an answer to a post with %s is invalid_response", async (_name, body) => {
    const slack = new FakeSlack();
    slack.scripted.set("chat.postMessage", [{ status: 200, body }]);
    await expect(post(slack)).rejects.toMatchObject({
      method: "chat.postMessage",
      code: "invalid_response",
    });
  });

  it("an answer that is not a JSON object is invalid_response", async () => {
    for (const body of ["not json", "[1]", "null"]) {
      const slack = new FakeSlack();
      slack.scripted.set("chat.postMessage", [{ status: 200, body: undefined }]);
      const spyFetch: typeof fetch = () => Promise.resolve(new Response(body, { status: 200 }));
      const api = new SlackApiClient({ botToken: "t", clock: clock(), fetch: spyFetch });
      await expect(api.postMessage(message)).rejects.toMatchObject({ code: "invalid_response" });
    }
  });

  it("ok:false with no error is unknown_error, with one it is Slack's code", async () => {
    const slack = new FakeSlack();
    slack.scripted.set("chat.postMessage", [{ status: 200, body: { ok: false } }]);
    await expect(post(slack)).rejects.toMatchObject({ code: "unknown_error" });
    slack.scripted.set("chat.postMessage", [
      { status: 200, body: { ok: false, error: "is_archived" } },
    ]);
    await expect(post(slack)).rejects.toMatchObject({ code: "is_archived" });
    slack.scripted.set("chat.postMessage", [
      { status: 200, body: { ok: "true", channel: "C", ts: "1" } },
    ]);
    await expect(post(slack)).rejects.toMatchObject({ code: "unknown_error" });
  });

  it("a Socket Mode URL answer without a url, or without wss://, is invalid_response", async () => {
    const slack = new FakeSlack();
    slack.scripted.set("apps.connections.open", [{ status: 200, body: { ok: true } }]);
    await expect(slack.api(clock()).openSocketUrl()).rejects.toMatchObject({
      method: "apps.connections.open",
      code: "invalid_response",
    });
    slack.scripted.set("apps.connections.open", [
      { status: 200, body: { ok: true, url: "https://x" } },
    ]);
    await expect(slack.api(clock()).openSocketUrl()).rejects.toMatchObject({
      code: "invalid_response",
    });
    slack.scripted.set("apps.connections.open", [
      { status: 200, body: { ok: true, url: "wss://x" } },
    ]);
    expect(await slack.api(clock()).openSocketUrl()).toBe("wss://x");
  });

  it("a missing app token names the method", async () => {
    const api = new SlackApiClient({ botToken: "t", clock: clock(), fetch: new FakeSlack().fetch });
    await expect(api.openSocketUrl()).rejects.toMatchObject({
      method: "apps.connections.open",
      code: "no_app_token",
    });
  });
});

describe("SlackApiClient rate limits", () => {
  async function waits(header: string | undefined, retries?: number): Promise<number[]> {
    const delays: number[] = [];
    let calls = 0;
    const limited: typeof fetch = () => {
      calls += 1;
      return Promise.resolve(
        calls === 1
          ? new Response("{}", {
              status: 429,
              headers: header === undefined ? {} : { "retry-after": header },
            })
          : Response.json({ ok: true, channel: "C1", ts: "1.2" }),
      );
    };
    const api = new SlackApiClient({
      botToken: "t",
      clock: stubClock(delays),
      fetch: limited,
      ...(retries === undefined ? {} : { maxRateLimitRetries: retries }),
    });
    await api.postMessage(message);
    return delays;
  }

  it.each([
    ["2", 2000],
    ["60", 60_000],
    ["61", 60_000],
    ["86400", 60_000],
    ["0.5", 500],
    ["0", 1000],
    ["-3", 1000],
    ["abc", 1000],
    ["Infinity", 1000],
    [undefined, 1000],
  ])("Retry-After %j waits %d ms", async (header, expected) => {
    expect(await waits(header)).toStrictEqual([expected]);
  });

  it("retries at most maxRateLimitRetries times (default 3) and then raises http_429", async () => {
    for (const [retries, calls] of [
      [undefined, 4],
      [0, 1],
      [1, 2],
    ] as const) {
      let count = 0;
      const always: typeof fetch = () => {
        count += 1;
        return Promise.resolve(
          new Response("{}", { status: 429, headers: { "retry-after": "1" } }),
        );
      };
      const delays: number[] = [];
      const api = new SlackApiClient({
        botToken: "t",
        clock: stubClock(delays),
        fetch: always,
        ...(retries === undefined ? {} : { maxRateLimitRetries: retries }),
      });
      await expect(api.postMessage(message)).rejects.toMatchObject({ code: "http_429" });
      expect(count).toBe(calls);
      expect(delays).toHaveLength(calls - 1);
    }
  });

  it("only a 429 is waited out: a 500 is raised at once", async () => {
    const delays: number[] = [];
    let count = 0;
    const failing: typeof fetch = () => {
      count += 1;
      return Promise.resolve(new Response("{}", { status: 500 }));
    };
    const api = new SlackApiClient({ botToken: "t", clock: stubClock(delays), fetch: failing });
    await expect(api.postMessage(message)).rejects.toMatchObject({ code: "http_500" });
    expect([count, delays]).toStrictEqual([1, []]);
  });
});

describe("SlackApiClient time limit", () => {
  /** A `fetch` that never answers, and the signals it was given. */
  const silent = (signals: (AbortSignal | null | undefined)[]): typeof fetch => {
    return (_input, init) => {
      signals.push(init?.signal);
      return new Promise<Response>(() => undefined);
    };
  };
  const outcomeOf = async (virtual: VirtualClock, api: SlackApiClient, wait: number[]) => {
    let outcome: unknown = "waiting";
    const seen: unknown[] = [];
    void api.postMessage(message).catch((error: unknown) => {
      outcome = error;
    });
    for (const one of wait) {
      await settle();
      await virtual.advance(seconds(one));
      await settle();
      seen.push(outcome);
    }
    return seen;
  };

  it("gives up a call Slack never answers after 30 s, and aborts it", async () => {
    const [virtual, signals] = [clock(), [] as (AbortSignal | null | undefined)[]];
    const api = new SlackApiClient({ botToken: "t", clock: virtual, fetch: silent(signals) });
    const [before, after] = await outcomeOf(virtual, api, [29, 1]);
    expect(before).toBe("waiting");
    expect(after).toBeInstanceOf(SlackApiError);
    expect(after).toMatchObject({ method: "chat.postMessage", code: "timeout" });
    expect(signals.map((one) => one?.aborted)).toStrictEqual([true]);
  });

  it("covers the body too, and takes the limit of its options", async () => {
    const virtual = clock();
    const stuck = new ReadableStream<Uint8Array>();
    const api = new SlackApiClient({
      botToken: "t",
      clock: virtual,
      fetch: () => Promise.resolve(new Response(stuck)),
      timeout: seconds(5),
    });
    const [before, after] = await outcomeOf(virtual, api, [4, 1]);
    expect(before).toBe("waiting");
    expect(after).toMatchObject({ code: "timeout" });
  });

  it("leaves no timer behind an answered call", async () => {
    const signals: AbortSignal[] = [];
    const virtual = clock();
    const watched = {
      now: () => virtual.now(),
      sleep: (delay: Parameters<VirtualClock["sleep"]>[0], signal?: AbortSignal) => {
        if (signal !== undefined) signals.push(signal);
        return virtual.sleep(delay, signal);
      },
    };
    await new FakeSlack().api(watched).postMessage(message);
    expect(signals.map((one) => one.aborted)).toStrictEqual([true]);
  });
});

describe("SlackApiClient membership reads", () => {
  it("returns false when response_metadata is absent and sends a form content type", async () => {
    const seen: (RequestInit | undefined)[] = [];
    const spyFetch: typeof fetch = (_input, init) => {
      seen.push(init);
      return Promise.resolve(Response.json({ ok: true, members: ["U0BOB"] }));
    };
    const api = new SlackApiClient({ botToken: "t", clock: clock(), fetch: spyFetch });
    const found = await api.isInConversation("C0ROOM", "U0ANN", new AbortController().signal);
    expect(found).toBe(false);
    expect(new Headers(seen[0]?.headers).get("content-type")).toBe(
      "application/x-www-form-urlencoded; charset=utf-8",
    );
  });

  it("rejects with invalid_response when Slack omits the member list", async () => {
    const spyFetch: typeof fetch = () => Promise.resolve(Response.json({ ok: true }));
    const api = new SlackApiClient({ botToken: "t", clock: clock(), fetch: spyFetch });
    await expect(
      api.isInConversation("C0ROOM", "U0ANN", new AbortController().signal),
    ).rejects.toMatchObject({ method: "conversations.members", code: "invalid_response" });
    await expect(
      api.isInUserGroup("S0TEAM", "U0ANN", new AbortController().signal),
    ).rejects.toMatchObject({ method: "usergroups.users.list", code: "invalid_response" });
  });

  it("aborts the request when the caller's signal aborts", async () => {
    let seen: AbortSignal | null | undefined;
    const spyFetch: typeof fetch = (_input, init) => {
      seen = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    };
    const api = new SlackApiClient({ botToken: "t", clock: clock(), fetch: spyFetch });
    const controller = new AbortController();
    const pending = api.isInConversation("C0ROOM", "U0ANN", controller.signal);
    await settle();
    expect(seen?.aborted).toBe(false);
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
    expect(seen?.aborted).toBe(true);
  });
});
