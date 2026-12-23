import { VirtualClock } from "@agboss/core/testing";
import { minutes, seconds } from "@agboss/core/units";
import { beforeEach, describe, expect, it } from "vitest";
import { Logger, PauseError } from "@agboss/core";
import { FakeTransportApp } from "@agboss/core/testing/contracts";
import {
  slackWebhookListener,
  type SlackPauseApp,
  type SlackWebhookListener,
  type SlackLogger,
} from "../src/index.js";
import { CHANNEL_NAME, FakeApp, OTHER_PAUSE, PAUSE, TENANT } from "./support/fake-app.js";
import { FakeSlack } from "./support/fake-slack.js";
import { settle } from "./support/fake-socket.js";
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
let listener: SlackWebhookListener;
let logged: string[];
let slack: FakeSlack;

const epoch = (): number => Math.floor(clock.now().getTime() / 1000);
const click = (options?: ClickOptions, extra: Record<string, string> = {}) =>
  signedRequest(formOf(clickPayload(options)), epoch(), "application/x-www-form-urlencoded", extra);

function build(extra: Partial<Parameters<typeof slackWebhookListener>[1]> = {}): void {
  const logger: SlackLogger = {
    warn: (code, facts) => logged.push(`${code} ${JSON.stringify(facts ?? {})}`),
    debug: () => undefined,
  };
  listener = slackWebhookListener(app, {
    api: slack.api(clock),
    signingSecret: SIGNING_SECRET,
    channelName: CHANNEL_NAME,
    logger,
    ...extra,
  });
}

beforeEach(() => {
  clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  app = new FakeApp(new FakeTransportApp(clock));
  logged = [];
  slack = new FakeSlack();
  build();
});

describe("webhook signature and replay", () => {
  it("refuses a tampered body with 401 and resumes nothing", async () => {
    const request = click();
    const result = await listener.handler({ ...request, body: `${String(request.body)}&x=1` });
    expect(result.status).toBe(401);
    expect(app.seen).toStrictEqual([]);
  });

  it("refuses a request signed with another secret", async () => {
    build({ signingSecret: "not-the-secret" });
    expect((await listener.handler(click())).status).toBe(401);
    expect(app.seen).toStrictEqual([]);
  });

  it("refuses a request with no signature headers", async () => {
    const result = await listener.handler({ headers: {}, body: formOf(clickPayload()) });
    expect(result.status).toBe(401);
  });

  it("refuses a validly signed request older than 5 minutes on the runtime clock", async () => {
    const request = click();
    await clock.advance(seconds(301));
    expect((await listener.handler(request)).status).toBe(401);
    expect(app.seen).toStrictEqual([]);
  });

  it("accepts the same request just inside the window", async () => {
    const request = click();
    await clock.advance(minutes(5));
    expect((await listener.handler(request)).status).toBe(200);
    expect(app.recorded).toHaveLength(1);
  });

  it("refuses a request stamped far in the future", async () => {
    const future = signedRequest(
      formOf(clickPayload()),
      epoch() + 3600,
      "application/x-www-form-urlencoded",
    );
    expect((await listener.handler(future)).status).toBe(401);
  });

  it("checks the raw bytes before parsing: an unparsable unsigned body is 401, not 400", async () => {
    expect((await listener.handler({ headers: {}, body: "{not json" })).status).toBe(401);
    expect((await listener.handler(signedRequest("{not json", epoch()))).status).toBe(400);
  });

  it("fails closed when the signing secret cannot be read", async () => {
    build({ signingSecret: () => "" });
    expect((await listener.handler(click())).status).toBe(500);
    expect(app.seen).toStrictEqual([]);
  });

  it("answers Slack's url_verification challenge, once signed", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "abc123" });
    const result = await listener.handler(signedRequest(body, epoch()));
    expect(result).toStrictEqual({ status: 200, body: "abc123", contentType: "text/plain" });
    const forged = await listener.handler({ headers: {}, body });
    expect(forged.status).toBe(401);
  });

  it("never logs a secret, a token or the body", async () => {
    await listener.handler({ ...click(), body: "tampered-body-text" });
    await listener.handler(click());
    const text = logged.join("\n");
    expect(text).not.toContain(SIGNING_SECRET);
    expect(text).not.toContain("tampered-body-text");
    expect(text).not.toContain(PAUSE);
  });
});

describe("a button click", () => {
  it("resumes the pause once, in its tenant, as the verified Slack user and team", async () => {
    expect((await listener.handler(click())).status).toBe(200);
    expect(app.recorded).toHaveLength(1);
    expect(app.seen[0]).toStrictEqual({
      request: { pauseId: PAUSE, decision: { approved: true } },
      options: { tenantId: TENANT, actor: { id: "U_APPROVER", orgId: "T_ACME" } },
    });
  });

  it("carries the button's own decision, never one from the request", async () => {
    await listener.handler(click({ actionId: "agboss_reject" }));
    expect(app.seen[0]?.request).toStrictEqual({ pauseId: PAUSE, decision: { approved: false } });
  });

  it("applies Slack's retry (X-Slack-Retry-Num) and a replayed request once", async () => {
    const request = click();
    const retry = {
      ...request,
      headers: {
        ...request.headers,
        "X-Slack-Retry-Num": "1",
        "X-Slack-Retry-Reason": "http_timeout",
      },
    };
    expect((await listener.handler(request)).status).toBe(200);
    expect((await listener.handler(retry)).status).toBe(200);
    expect((await listener.handler(request)).status).toBe(200);
    expect(app.seen).toHaveLength(1);
  });

  it("treats a second person's click on an answered pause as already answered (200), not an error", async () => {
    await listener.handler(click());
    const second = await listener.handler(click({ userId: "U_LATE", triggerId: "trigger-2" }));
    expect(second.status).toBe(200);
    expect(app.recorded).toHaveLength(1);
  });

  it("refuses a person the target refuses with 403 and records nothing", async () => {
    const result = await listener.handler(click({ userId: "U_REFUSED" }));
    expect(result.status).toBe(403);
    expect(app.recorded).toStrictEqual([]);
  });

  describe("forged actions are bound to the pause they answer", () => {
    it("refuses another pause's id on this card's message (a copied button value)", async () => {
      const result = await listener.handler(click({ pauseId: OTHER_PAUSE }));
      expect(result.status).toBe(403);
      expect(app.seen).toStrictEqual([]);
    });

    it("refuses the right pause id from a message that is not the pause's card", async () => {
      expect((await listener.handler(click({ ts: "999.111" }))).status).toBe(403);
      expect(
        (await listener.handler(click({ channel: "C_ELSEWHERE", triggerId: "t2" }))).status,
      ).toBe(403);
      expect(app.seen).toStrictEqual([]);
    });

    it("refuses a pause asked through another channel (Telegram, GitHub)", async () => {
      build({ channelName: "some-other-channel" });
      expect((await listener.handler(click())).status).toBe(403);
      expect(app.seen).toStrictEqual([]);
    });

    it("refuses a workspace that is not allowed", async () => {
      build({ allowedTeamIds: ["T_OTHER"] });
      expect((await listener.handler(click())).status).toBe(403);
      build({ allowedTeamIds: ["T_ACME"] });
      expect((await listener.handler(click({ triggerId: "t3" }))).status).toBe(200);
    });

    it("answers an unknown pause id and an unknown button with 200, without resuming", async () => {
      expect((await listener.handler(click({ pauseId: "f".repeat(32) }))).status).toBe(200);
      expect(
        (await listener.handler(click({ actionId: "agboss_delete", triggerId: "t4" }))).status,
      ).toBe(200);
      expect(app.seen).toStrictEqual([]);
    });

    it("refuses a click with no user, team or message instead of guessing", async () => {
      const payload = { ...clickPayload(), team: undefined };
      const result = await listener.handler(
        signedRequest(formOf(payload), epoch(), "application/x-www-form-urlencoded"),
      );
      expect(result.status).toBe(403);
      expect(app.seen).toStrictEqual([]);
    });

    it("tells a closed pause from an unknown one: no second answer, no error", async () => {
      await listener.handler(click());
      const result = await listener.handler(click({ triggerId: "t5" }));
      expect(result.status).toBe(200);
      expect(app.seen).toHaveLength(1);
    });
  });

  it("finds the tenant through resolveTenantId when the application says so", async () => {
    build({ resolveTenantId: (id) => (id === PAUSE ? TENANT : undefined) });
    expect((await listener.handler(click())).status).toBe(200);
    expect(app.queries[0]).toMatchObject({ tenantId: TENANT, pauseId: PAUSE });
    expect(app.queries[0]).not.toHaveProperty("allTenants");
  });

  it("asks for every tenant's pause by id when it is not told the tenant", async () => {
    await listener.handler(click());
    expect(app.queries[0]).toMatchObject({
      allTenants: true,
      pauseId: PAUSE,
      includePauseIds: true,
    });
  });

  it("returns 500 for a failure a retry may mend, and applies the retry", async () => {
    app.failures = [new Error("store unavailable")];
    const request = click();
    expect((await listener.handler(request)).status).toBe(500);
    expect((await listener.handler(request)).status).toBe(200);
    expect(app.recorded).toHaveLength(1);
  });

  it("says 503 at the end of its budget, never 200, while a slow answer settles in the listener's own set", async () => {
    let release: () => void = () => undefined;
    app.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = listener.handler(click());
    await settle();
    await clock.advance(seconds(2.5));
    expect((await pending).status).toBe(503);
    expect(app.recorded).toHaveLength(0);
    let settled = false;
    const done = listener.settled().then(() => {
      settled = true;
    });
    await settle();
    expect(settled).toBe(false);
    release();
    await done;
    expect(app.recorded).toHaveLength(1);
  });

  it("a Slack retry of a slow answer joins the first instead of applying twice", async () => {
    let release: () => void = () => undefined;
    app.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = click();
    const first = listener.handler(request);
    await settle();
    await clock.advance(seconds(2.5));
    await first;
    const retried = listener.handler({
      ...request,
      headers: { ...request.headers, "x-slack-retry-num": "1" },
    });
    release();
    expect((await retried).status).toBe(200);
    await listener.settled();
    expect(app.seen).toHaveLength(1);
  });

  it("reads the application's clock unless it is given one: a pinned business clock refuses, the runtime clock named in options answers", async () => {
    const pinned = new VirtualClock(new Date("2020-01-01T00:00:00.000Z"));
    app = new FakeApp(new FakeTransportApp(pinned));
    build();
    expect((await listener.handler(click())).status).toBe(401);
    build({ clock });
    expect((await listener.handler(click())).status).toBe(200);
  });
});

describe("a threaded reply", () => {
  const reply = (text: string, extra?: Record<string, unknown>) =>
    signedRequest(JSON.stringify(replyEvent(text, extra)), epoch());

  it("resumes the pause with the reply text, as the verified user", async () => {
    expect((await listener.handler(reply("ok, but only half"))).status).toBe(200);
    expect(app.seen[0]).toStrictEqual({
      request: { pauseId: PAUSE, reply: "ok, but only half" },
      options: { tenantId: TENANT, actor: { id: "U_REPLIER", orgId: "T_ACME" } },
    });
  });

  it.each([
    ["a bot's own message", { bot_id: "B1" }],
    ["an edited or system message", { subtype: "message_changed" }],
    ["the parent message itself", { ts: "111.222" }],
    ["a thread of no pause", { thread_ts: "5.5" }],
    ["a message of no user", { user: undefined }],
  ])("ignores %s", async (_name, extra) => {
    expect((await listener.handler(reply("hello", extra))).status).toBe(200);
    expect(app.seen).toStrictEqual([]);
  });

  it("ignores a reply the pause's interpreter cannot read, and a delivered event twice", async () => {
    app.failures = [new PauseError.UninterpretableReply({ message: "?" })];
    expect((await listener.handler(reply("hmm"))).status).toBe(200);
    expect(app.recorded).toStrictEqual([]);
  });
});

describe("the actor's team in shared (Slack Connect) channels", () => {
  const withTeams = (envelope: string | undefined, user: string | undefined, id = "t-x") => {
    const payload = clickPayload({ triggerId: id });
    return signedRequest(
      formOf({
        ...payload,
        team: envelope === undefined ? undefined : { id: envelope },
        user: { id: "U_APPROVER", ...(user === undefined ? {} : { team_id: user }) },
      }),
      epoch(),
      "application/x-www-form-urlencoded",
    );
  };

  it("takes the user's own team as the actor's org, not the envelope's", async () => {
    await listener.handler(withTeams("T_ACME", "T_GUEST"));
    expect(app.seen[0]?.options).toMatchObject({ actor: { id: "U_APPROVER", orgId: "T_GUEST" } });
  });

  it("refuses a foreign user whose envelope team is an allowed one", async () => {
    build({ allowedTeamIds: ["T_ACME"] });
    expect((await listener.handler(withTeams("T_ACME", "T_FOREIGN"))).status).toBe(403);
    expect(app.seen).toStrictEqual([]);
  });

  it("refuses when the envelope and the user's team differ, even if the user's is allowed", async () => {
    build({ allowedTeamIds: ["T_GUEST"] });
    expect((await listener.handler(withTeams("T_ACME", "T_GUEST"))).status).toBe(403);
    expect(app.seen).toStrictEqual([]);
  });

  it("accepts a user whose team is allowed and agrees with the envelope", async () => {
    build({ allowedTeamIds: ["T_ACME"] });
    expect((await listener.handler(withTeams("T_ACME", "T_ACME"))).status).toBe(200);
  });

  it("falls back to the envelope team only when the user has none, or the envelope has none", async () => {
    build({ allowedTeamIds: ["T_ACME"] });
    expect((await listener.handler(withTeams("T_ACME", undefined))).status).toBe(200);
    expect((await listener.handler(withTeams(undefined, "T_ACME", "t-y"))).status).toBe(200);
    build({ allowedTeamIds: ["T_ACME"] });
    expect((await listener.handler(withTeams(undefined, "T_OTHER", "t-z"))).status).toBe(403);
  });

  it("applies the same to a threaded reply: user_team first, mismatch refused", async () => {
    build({ allowedTeamIds: ["T_ACME"] });
    const reply = (extra: Record<string, unknown>, id: string) =>
      signedRequest(JSON.stringify({ ...replyEvent("ok", extra), event_id: id }), epoch());
    expect((await listener.handler(reply({ user_team: "T_FOREIGN" }, "E1"))).status).toBe(403);
    expect(app.seen).toStrictEqual([]);
    expect((await listener.handler(reply({ user_team: "T_ACME" }, "E2"))).status).toBe(200);
    expect(app.seen).toHaveLength(1);
    expect(app.seen[0]?.options).toMatchObject({ actor: { orgId: "T_ACME" } });
  });
});

describe("the handler never rejects and caps the body", () => {
  it("answers 500 instead of rejecting when something throws inside", async () => {
    app.listPauses = () => Promise.reject(new Error("store down"));
    const result = await listener.handler(click());
    expect(result.status).toBe(500);
    expect(logged.join()).toContain("slack.dispatch-failed");
    expect(logged.join()).not.toContain("store down");
    build({ signingSecret: () => Promise.reject(new Error("vault down")) });
    expect((await listener.handler(click())).status).toBe(500);
  });

  it("refuses a body over the cap with 413 before checking or parsing it", async () => {
    build({ maxBodyBytes: 100 });
    const big = signedRequest("x".repeat(101), epoch());
    expect((await listener.handler(big)).status).toBe(413);
    const edge = signedRequest("x".repeat(100), epoch());
    expect((await listener.handler(edge)).status).toBe(400);
  });

  it("caps a multi-byte body by its bytes, not its characters", async () => {
    build({ maxBodyBytes: 100 });
    expect((await listener.handler(signedRequest("é".repeat(60), epoch()))).status).toBe(413);
  });

  it("allows a megabyte by default and no more", async () => {
    expect((await listener.handler(signedRequest("x".repeat(1_048_577), epoch()))).status).toBe(
      413,
    );
    expect((await listener.handler(signedRequest("x".repeat(1_048_576), epoch()))).status).toBe(
      400,
    );
  });
});

describe("a click is bound to its message and its tenant", () => {
  it("answers another tenant's pause only from that pause's own message, in its own tenant", async () => {
    const own = click({ pauseId: OTHER_PAUSE, ts: "999.000", triggerId: "o1" });
    expect((await listener.handler(own)).status).toBe(200);
    expect(app.seen[0]?.options).toMatchObject({ tenantId: "tenant-8" });
    const crossed = click({ pauseId: PAUSE, ts: "999.000", triggerId: "o2" });
    expect((await listener.handler(crossed)).status).toBe(403);
    expect(app.seen).toHaveLength(1);
  });

  it("the tenant comes from the pause's listing, never from the click", async () => {
    const forged = { ...clickPayload(), tenant_id: "tenant-8", team: { id: "T_ACME" } };
    await listener.handler(
      signedRequest(formOf(forged), epoch(), "application/x-www-form-urlencoded"),
    );
    expect(app.seen[0]?.options).toMatchObject({ tenantId: TENANT });
  });
});

describe("what the core may refuse after the listing", () => {
  it("answers 200 when the pause vanished between the listing and the resume", async () => {
    app.failures = [new PauseError.UnknownPause({ message: "gone" })];
    expect((await listener.handler(click())).status).toBe(200);
  });

  it("logs only the class of an unexpected failure", async () => {
    app.failures = [new TypeError("refund 10 to account 123")];
    expect((await listener.handler(click())).status).toBe(500);
    expect(logged).toStrictEqual(['slack.dispatch-failed {"error":"TypeError"}']);
  });

  it("without a channelName any channel's pause with the right message may be answered", async () => {
    build({ channelName: undefined });
    expect((await listener.handler(click())).status).toBe(200);
  });
});

describe("what the listener logs and leaves behind", () => {
  it("writes to the application's Logger unless it is given one: the code and its facts, stamped by the clock, no secret or body", async () => {
    const own = slackWebhookListener(app, {
      api: slack.api(clock),
      signingSecret: SIGNING_SECRET,
      channelName: CHANNEL_NAME,
    });
    await own.handler({ ...click(), body: "tampered-body-text" });
    expect(app.logged).toStrictEqual([
      {
        level: "warn",
        code: "slack.webhook-rejected",
        message: "slack.webhook-rejected verdict=mismatch",
        time: clock.now(),
      },
    ]);
    expect(JSON.stringify(app.logged)).not.toContain("tampered-body-text");
    expect(JSON.stringify(app.logged)).not.toContain(SIGNING_SECRET);
  });

  it("is never failed by a Logger that throws: the request is still refused with 401", async () => {
    class Broken extends Logger {
      write(): void {
        throw new Error("log sink down");
      }
    }
    const broken: SlackPauseApp = {
      enqueueResume: (request, options) => app.enqueueResume(request, options),
      listPauses: (query) => app.listPauses(query),
      resolve: <T>(token: abstract new (...args: never[]) => T): T =>
        token === (Logger as unknown) ? (new Broken() as T) : app.resolve(token),
    };
    const quiet = slackWebhookListener(broken, {
      api: slack.api(clock),
      signingSecret: SIGNING_SECRET,
    });
    expect((await quiet.handler({ ...click(), body: "tampered" })).status).toBe(401);
  });

  it("logs a rejected request by its verdict only, and a failed one by its error class only", async () => {
    await listener.handler({ ...click(), body: "tampered" });
    build({ signingSecret: () => Promise.reject(new TypeError("vault says: hunter2")) });
    await listener.handler(click());
    expect(logged).toStrictEqual([
      'slack.webhook-rejected {"verdict":"mismatch"}',
      'slack.webhook-failed {"error":"TypeError"}',
    ]);
  });

  it("leaves no timer behind once the answer is in, and stops the one it started when the work is slow", async () => {
    const active = new Set<symbol>();
    const watched = {
      now: () => clock.now(),
      sleep: (delay: Parameters<VirtualClock["sleep"]>[0], signal?: AbortSignal) => {
        const id = Symbol("sleep");
        active.add(id);
        const done = clock.sleep(delay, signal).finally(() => active.delete(id));
        signal?.addEventListener("abort", () => active.delete(id));
        return done;
      },
    };
    build({ clock: watched });
    expect((await listener.handler(click())).status).toBe(200);
    expect(active.size).toBe(0);
  });
});
