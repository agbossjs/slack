/**
 * A review for a Slack channel, a user group or a workspace, on a real application: the core takes the answer only of a person
 * the listener verified, and the listener asks Slack at the time of the answer. Whatever goes wrong there makes no member.
 */
import { Channel, PauseStatus, type PauseAssignee } from "@agboss/core";
import { findChannelPauses } from "@agboss/core/channel-transport";
import { testWith, VirtualClock, type TestApp } from "@agboss/core/testing";
import { days, seconds } from "@agboss/core/units";
import { beforeEach, describe, expect } from "vitest";
import {
  SlackChannel,
  slackWebhookListener,
  startSlackSocketMode,
  type SlackApiClient,
  type SlackInboundOptions,
} from "../src/index.js";
import { FakeSlack } from "./support/fake-slack.js";
import { settle } from "./support/fake-socket.js";
import { ReviewTask, askReview, groupApplication } from "./support/group-application.js";
import {
  SIGNING_SECRET,
  clickPayload,
  formOf,
  replyEvent,
  signedRequest,
} from "./support/signed.js";

const CARD = { channel: "C0123456789", ts: "1767603600.123456" };
const ROOM = "C0FINANCE1";
const TEAM_GROUP = "S0FINANCE1";
const ANN = "U0ANN";
const SHIP = { actionId: "ship", label: "Ship", decision: { approved: true } };
const REFUSED = "You may not answer this request.";
const UNCHECKED =
  "I could not check whether you may answer this request, so nothing was recorded. Please try again.";

let slack: FakeSlack;
let api: SlackApiClient;

const settings = { target: ReviewTask, ttl: days(1), description: "Asks for a review in Slack" };

@Channel({ name: "review-slack", ...settings })
class ReviewSlack extends SlackChannel<ReviewTask> {
  constructor() {
    super({ api, channel: CARD.channel, buttons: [SHIP] });
  }
}

/** The same channel, of one workspace only. */
@Channel({ name: "review-slack", ...settings })
class AcmeSlack extends SlackChannel<ReviewTask> {
  constructor() {
    super({ api, channel: CARD.channel, buttons: [SHIP], teamId: "T_ACME" });
  }
}

const test = testWith(groupApplication(ReviewSlack));
const acmeTest = testWith(groupApplication(AcmeSlack));

beforeEach(() => {
  slack = new FakeSlack();
  slack.nextTs = CARD.ts;
  api = slack.api(new VirtualClock());
});

async function asked(
  app: TestApp,
  clock: VirtualClock,
  assignees: readonly PauseAssignee[] | undefined,
  extra: Partial<SlackInboundOptions> = {},
) {
  expect(await askReview(app, assignees)).toBe("paused");
  const listener = slackWebhookListener(app, {
    api: slack.api(clock),
    signingSecret: SIGNING_SECRET,
    channelName: "review-slack",
    buttons: [SHIP],
    allTenants: true,
    ...extra,
  });
  const query = { channel: "review-slack", allTenants: true } as const;
  const { pauseId = "" } = (await findChannelPauses(app, query)).items[0] ?? {};
  let nonce = 0;
  const post = async (body: string, type?: string): Promise<number> => {
    const at = Math.floor(clock.now().getTime() / 1000);
    return (await listener.handle(signedRequest(body, at, type))).status;
  };
  return {
    click: (userId = ANN, teamId = "T_ACME") => {
      nonce += 1;
      const payload = clickPayload({
        pauseId,
        actionId: SHIP.actionId,
        userId,
        teamId,
        triggerId: `t${String(nonce)}`,
        ...CARD,
      });
      return post(formOf(payload), "application/x-www-form-urlencoded");
    },
    reply: (text: string) =>
      post(
        JSON.stringify(replyEvent(text, { user: ANN, channel: CARD.channel, thread_ts: CARD.ts })),
      ),
    isOpen: async () => {
      const { items } = await findChannelPauses(app, { ...query, pauseId });
      return items[0]?.status === PauseStatus.Pending;
    },
    told: async () => {
      await listener.settled();
      return slack.callsTo("chat.postEphemeral").map((call) => call.body.text);
    },
  };
}

describe("a review for a group is answered by its members, as Slack names them now", () => {
  test("a member of the Slack channel answers by a click; the card names the channel", async ({
    app,
    clock,
  }) => {
    slack.members.set(ROOM, [ANN]);
    const ask = await asked(app, clock, [{ group: ROOM }]);
    expect(JSON.stringify(slack.callsTo("chat.postMessage")[0]?.body.blocks)).toContain(
      `For: <#${ROOM}>`,
    );
    expect(await ask.click()).toBe(200);
    expect(await ask.isOpen()).toBe(false);
    expect(await ask.told()).toStrictEqual([]);
    expect(slack.callsTo("conversations.members")[0]?.body).toMatchObject({ channel: ROOM });
  });

  test("a member of the user group answers by a reply", async ({ app, clock }) => {
    slack.members.set(TEAM_GROUP, ["U0BOB", ANN]);
    const ask = await asked(app, clock, [{ group: TEAM_GROUP }]);
    expect(JSON.stringify(slack.callsTo("chat.postMessage")[0]?.body.blocks)).toContain(
      `For: <!subteam^${TEAM_GROUP}>`,
    );
    expect(await ask.reply("ship it")).toBe(200);
    expect(await ask.isOpen()).toBe(false);
    expect(slack.callsTo("usergroups.users.list")[0]?.body).toStrictEqual({
      usergroup: TEAM_GROUP,
    });
  });

  test("a member on the second page of a large channel is found", async ({ app, clock }) => {
    slack.members.set(ROOM, [...Array.from({ length: 1000 }, (_, i) => `U0P${String(i)}`), ANN]);
    const ask = await asked(app, clock, [{ group: ROOM }]);
    expect(await ask.click()).toBe(200);
    expect(await ask.isOpen()).toBe(false);
    expect(slack.callsTo("conversations.members")).toHaveLength(2);
  });

  test("one of several groups is enough, also when another cannot be checked", async ({
    app,
    clock,
  }) => {
    slack.members.set(TEAM_GROUP, [ANN]);
    slack.scripted.set("conversations.members", [
      { status: 200, body: { ok: false, error: "missing_scope" } },
    ]);
    const ask = await asked(app, clock, [{ group: ROOM }, { group: TEAM_GROUP }]);
    expect(await ask.click()).toBe(200);
    expect(await ask.isOpen()).toBe(false);
  });

  test("a person who is no member is refused, and one who left since the last answer too", async ({
    app,
    clock,
  }) => {
    slack.members.set(ROOM, ["U0BOB"]);
    const ask = await asked(app, clock, [{ group: ROOM }]);
    expect(await ask.click()).toBe(200);
    expect(await ask.isOpen()).toBe(true);
    expect(await ask.told()).toStrictEqual([REFUSED]);
    slack.members.set(ROOM, [ANN]);
    expect(await ask.click("U0BOB")).toBe(200);
    expect(await ask.isOpen()).toBe(true);
    expect(await ask.click()).toBe(200);
    expect(await ask.isOpen()).toBe(false);
  });

  test("the group's id is nobody's own id, and an id Slack has no such group for has no members", async ({
    app,
    clock,
  }) => {
    const ask = await asked(app, clock, [{ group: "finance" }]);
    expect(await ask.click("finance")).toBe(200);
    expect(await ask.isOpen()).toBe(true);
    expect(await ask.told()).toStrictEqual([REFUSED]);
    expect(slack.callsTo("conversations.members")).toStrictEqual([]);
  });

  test("a person named beside a group answers though the group cannot be checked", async ({
    app,
    clock,
  }) => {
    slack.scripted.set("conversations.members", [{ status: 500 }]);
    const ask = await asked(app, clock, [{ group: ROOM }, ANN]);
    expect(await ask.click()).toBe(200);
    expect(await ask.isOpen()).toBe(false);
  });

  test("Slack is asked of nobody's membership when the review is for a person", async ({
    app,
    clock,
  }) => {
    const ask = await asked(app, clock, [ANN]);
    expect(await ask.click("U0BOB")).toBe(200);
    expect(await ask.isOpen()).toBe(true);
    expect(await ask.click()).toBe(200);
    expect(await ask.isOpen()).toBe(false);
    expect(slack.callsTo("conversations.members")).toStrictEqual([]);
  });
});

describe("a membership Slack did not confirm is none: nothing is recorded and the person is told why", () => {
  test.for([
    ["lacks the scope", { status: 200, body: { ok: false, error: "missing_scope" } }],
    ["is not in the channel", { status: 200, body: { ok: false, error: "not_in_channel" } }],
    ["fails", { status: 500 }],
    ["is rate limited", { status: 429, headers: { "retry-after": "30" } }],
    ["reads no list", { status: 200, body: { ok: true } }],
  ] as const)("the lookup %s", async ([, answer], { app, clock }) => {
    slack.members.set(ROOM, [ANN]);
    slack.scripted.set("conversations.members", [answer]);
    const ask = await asked(app, clock, [{ group: ROOM }]);
    expect(await ask.click()).toBe(200);
    expect(await ask.isOpen()).toBe(true);
    expect(await ask.told()).toStrictEqual([UNCHECKED]);
    // nothing of it is remembered: the next answer asks again
    expect(await ask.click()).toBe(200);
    expect(await ask.isOpen()).toBe(false);
  });

  test("the lookup takes longer than 2 seconds: the request is still answered within Slack's 3", async ({
    app,
    clock,
  }) => {
    slack.members.set(ROOM, [ANN]);
    slack.gates.set("conversations.members", new Promise<void>(() => undefined));
    const ask = await asked(app, clock, [{ group: ROOM }]);
    const status = ask.click();
    await settle();
    await clock.advance(seconds(2));
    expect(await status).toBe(200);
    expect(await ask.isOpen()).toBe(true);
    expect(await ask.told()).toStrictEqual([UNCHECKED]);
  });
});

describe("a review of one workspace", () => {
  test("is answered by its people, not by the same id of another workspace", async ({
    app,
    clock,
  }) => {
    const ask = await asked(app, clock, [{ id: ANN, orgId: "T_ACME" }]);
    expect(await ask.click(ANN, "T_OTHER")).toBe(200);
    expect(await ask.isOpen()).toBe(true);
    expect(await ask.told()).toStrictEqual([REFUSED]);
    expect(await ask.click()).toBe(200);
    expect(await ask.isOpen()).toBe(false);
  });

  acmeTest(
    "a channel of one workspace takes no other's answers, whoever the review is for",
    async ({ app, clock }) => {
      const ask = await asked(app, clock, undefined);
      expect(await ask.click(ANN, "T_OTHER")).toBe(200);
      expect(await ask.isOpen()).toBe(true);
      expect(await ask.click()).toBe(200);
      expect(await ask.isOpen()).toBe(false);
    },
  );

  acmeTest(
    "a review for another workspace fails at the ask, before a card is posted",
    async ({ app }) => {
      const review = askReview(app, [{ id: ANN, orgId: "T_OTHER" }]);
      expect(await review.catch(() => "failed")).not.toBe("paused");
      expect(slack.callsTo("chat.postMessage")).toStrictEqual([]);
    },
  );
});

describe("the tenants a listener serves", () => {
  test("without allTenants no listener starts, beside resolveTenantId too: a reply names no pause", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const refused = /^\[channel\.tenant-not-named\]/u;
    const options = { api: slack.api(clock), channelName: "review-slack" };
    const webhook = { ...options, signingSecret: SIGNING_SECRET };
    expect(() => slackWebhookListener(app, webhook)).toThrow(refused);
    expect(() => slackWebhookListener(app, { ...webhook, resolveTenantId: () => "acme" })).toThrow(
      refused,
    );
    expect(() => startSlackSocketMode(app, options)).toThrow(refused);
  });

  test("resolveTenantId names the tenant of a click and of a reply, and another tenant's pause is not found", async ({
    app,
    clock,
  }) => {
    let tenantId = "beta";
    const ask = await asked(app, clock, undefined, { resolveTenantId: () => tenantId });
    expect(await ask.click()).toBe(200);
    expect(await ask.reply("approve")).toBe(200);
    expect(await ask.isOpen()).toBe(true);
    expect(await ask.told()).toHaveLength(1);
    tenantId = "acme";
    expect(await ask.click()).toBe(200);
    expect(await ask.isOpen()).toBe(false);
  });
});
