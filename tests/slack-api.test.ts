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
