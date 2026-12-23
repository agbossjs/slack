import type { PauseActor, ResumeOptions, ResumeRequest } from "@agboss/core";
import {
  TRANSPORT_PAUSE,
  TransportDelivery,
  TransportUser,
  channelTransportContract,
  type ChannelTransportApp,
  type ChannelTransportHarness,
  type TransportAnswer,
  type TransportChannel,
} from "@agboss/core/testing/contracts";
import type { VirtualClock } from "@agboss/core/testing";
import { minutes } from "@agboss/core/units";
import {
  SlackChannel,
  slackWebhookListener,
  startSlackSocketMode,
  type SlackPauseApp,
} from "../src/index.js";
import { channelPauses, type FakePauses } from "./support/channel-pauses.setup.js";
import { FakeSlack } from "./support/fake-slack.js";
import { FakeSockets, settle } from "./support/fake-socket.js";
import { SIGNING_SECRET, clickPayload, formOf, signedRequest } from "./support/signed.js";

/** The `@Channel` name the contract's pause is listed with. */
const CONTRACT_CHANNEL_NAME = "refund-approval-channel";
/** The pause a send of the contract replaces: its card is posted first, so this pod holds it. */
const REPLACED_PAUSE = "fedcba9876543210fedcba9876543210";
const CARD = { channel: "C100", ts: "111.222" };
const REPLACED_CARD = { channel: "C100", ts: "333.444" };
/** Where an off-card answer arrives: another channel's message, however well it is signed. */
const ELSEWHERE = { channel: "C999", ts: "111.222" };

const ACTORS: Record<TransportUser, PauseActor> = {
  [TransportUser.Authorized]: { id: "U0AUTH", orgId: "T_ACME" },
  [TransportUser.Unauthorized]: { id: "U0DENIED", orgId: "T_ACME" },
};

const tsOf = (pauseId: string): string => (pauseId === REPLACED_PAUSE ? REPLACED_CARD.ts : CARD.ts);

const ASK = { input: { amount: 10 }, trail: [] };

/** The contract's fake application records an answer in `resume` only (agbossjs/agboss#1520); the transport queues it. */
const queueing = (app: ChannelTransportApp): SlackPauseApp & FakePauses => ({
  enqueueResume: (request: ResumeRequest, options?: ResumeOptions) => app.resume(request, options),
  findPauses: ({ pauseId, externalRef, tenantId }) =>
    app
      .listPauses({
        ...(tenantId === undefined ? { allTenants: true } : { tenantId }),
        pauseId,
        externalRef,
      })
      .then(channelPauses),
  resolve: (token) => app.resolve(token),
});

async function slackHarness(
  app: SlackPauseApp,
  clock: VirtualClock,
): Promise<ChannelTransportHarness> {
  const slack = new FakeSlack();
  const api = slack.api(clock);
  const podOf = (): TransportChannel => new SlackChannel({ api, channel: CARD.channel });
  const channel = podOf();
  slack.nextTs = REPLACED_CARD.ts;
  await channel.send({ ...ASK, pauseId: REPLACED_PAUSE });
  slack.nextTs = CARD.ts;
  const sent = await channel.send({ ...ASK, pauseId: TRANSPORT_PAUSE });
  const listener = slackWebhookListener(app, {
    api,
    channelName: CONTRACT_CHANNEL_NAME,
    signingSecret: SIGNING_SECRET,
  });
  const answerPayload = (answer: TransportAnswer, nonce: string) => {
    const card = answer.delivery === TransportDelivery.OffCard ? ELSEWHERE : CARD;
    return clickPayload({
      pauseId: answer.pauseId,
      actionId: answer.approve ? "agboss_approve" : "agboss_reject",
      userId: ACTORS[answer.user].id,
      channel: card.channel,
      ts: card.ts,
      triggerId: nonce,
    });
  };
  let nonce = 0;
  return {
    channel,
    externalRef: String(Reflect.get(sent as object, "externalRef")),
    anotherPod: podOf,
    actorOf: (user) => ACTORS[user],
    webhookRequest: (answer) => {
      nonce += 1;
      const body = formOf(answerPayload(answer, `t${String(nonce)}`));
      const stamp = Math.floor(clock.now().getTime() / 1000);
      const signed = signedRequest(body, stamp, "application/x-www-form-urlencoded");
      return { headers: signed.headers as Record<string, string>, body };
    },
    handle: async (request) =>
      (await listener.handle({ headers: request.headers, body: request.body })).status,
    natFree: async (answer) => {
      const sockets = new FakeSockets();
      nonce += 1;
      const handle = startSlackSocketMode(app, {
        api,
        sockets: sockets.factory,
        channelName: CONTRACT_CHANNEL_NAME,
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
  harness: ({ app, clock }) => slackHarness(queueing(app), clock),
});
