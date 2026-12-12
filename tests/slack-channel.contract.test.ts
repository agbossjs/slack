import type { PauseActor } from "@agboss/core";
import {
  TransportUser,
  channelTransportContract,
  type ChannelTransportApp,
  type ChannelTransportHarness,
  type TransportAnswer,
} from "@agboss/core/testing/contracts";
import type { VirtualClock } from "@agboss/core/testing";
import { minutes } from "@agboss/core/units";
import {
  SlackChannel,
  slackWebhookListener,
  startSlackSocketMode,
  type SlackPauseApp,
} from "../src/index.js";
import { CHANNEL_NAME } from "./support/fake-app.js";
import { FakeSlack } from "./support/fake-slack.js";
import { FakeSockets, settle } from "./support/fake-socket.js";
import { SIGNING_SECRET, clickPayload, formOf, signedRequest } from "./support/signed.js";

const PAUSE_TS: Record<string, string> = {
  "0123456789abcdef0123456789abcdef": "111.222",
  fedcba9876543210fedcba9876543210: "333.444",
};
const tsOf = (pauseId: string): string => PAUSE_TS[pauseId] ?? "999.999";

const ACTORS: Record<TransportUser, PauseActor> = {
  [TransportUser.Authorized]: { id: "U0AUTH", orgId: "T_ACME" },
  [TransportUser.Unauthorized]: { id: "U0DENIED", orgId: "T_ACME" },
};

/** The contract's listing, as a pause the Slack channel sent: its card's externalRef and its channel's name. */
function sentThroughSlack(app: ChannelTransportApp): SlackPauseApp {
  return {
    resume: (request, options) => app.resume(request, options),
    listPauses: async (query) => {
      const page = await app.listPauses(query);
      return {
        ...page,
        items: page.items.map((one) => ({
          ...one,
          channel: CHANNEL_NAME,
          externalRef: `C100:${tsOf(one.pauseId ?? "")}`,
        })),
      };
    },
  };
}

function slackHarness(app: ChannelTransportApp, clock: VirtualClock): ChannelTransportHarness {
  const slack = new FakeSlack();
  const api = slack.api(clock);
  const pauses = sentThroughSlack(app);
  const channel = new SlackChannel({
    api,
    channel: "C100",
    locate: (pauseId) => Promise.resolve({ channel: "C100", ts: tsOf(pauseId) }),
  });
  const listener = slackWebhookListener(pauses, {
    signingSecret: SIGNING_SECRET,
    clock,
    channelName: CHANNEL_NAME,
  });
  const answerPayload = (answer: TransportAnswer, nonce: string) =>
    clickPayload({
      pauseId: answer.pauseId,
      actionId: answer.approve ? "agboss_approve" : "agboss_reject",
      userId: ACTORS[answer.user].id,
      ts: tsOf(answer.pauseId),
      triggerId: nonce,
    });
  let nonce = 0;
  return {
    channel,
    actorOf: (user) => ACTORS[user],
    webhookRequest: (answer) => {
      nonce += 1;
      const body = formOf(answerPayload(answer, `t${String(nonce)}`));
      const stamp = Math.floor(clock.now().getTime() / 1000);
      const signed = signedRequest(body, stamp, "application/x-www-form-urlencoded");
      return { headers: signed.headers as Record<string, string>, body };
    },
    handle: async (request) =>
      (await listener.handler({ headers: request.headers, body: request.body })).status,
    natFree: async (answer) => {
      const sockets = new FakeSockets();
      nonce += 1;
      const handle = startSlackSocketMode(pauses, {
        api,
        clock,
        sockets: sockets.factory,
        channelName: CHANNEL_NAME,
      });
      await settle();
      sockets.opened[0]?.hello();
      await settle();
      sockets.opened[0]?.receive({
        envelope_id: `env-${String(nonce)}`,
        type: "interactive",
        payload: answerPayload(answer, `n${String(nonce)}`),
      });
      await handle.stop();
      return undefined;
    },
    upstreamEdits: (pauseId) =>
      slack.callsTo("chat.update").filter((call) => call.body.ts === tsOf(pauseId)).length,
    isReplaced: (pauseId) =>
      slack
        .callsTo("chat.update")
        .some(
          (call) =>
            call.body.ts === tsOf(pauseId) &&
            (call.body.blocks as { type: string }[]).every((block) => block.type !== "actions"),
        ),
  };
}

channelTransportContract({
  name: "Slack",
  replayWindow: minutes(5),
  harness: ({ app, clock }) => slackHarness(app, clock),
});
