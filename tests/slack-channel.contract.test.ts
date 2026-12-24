import type { PauseActor } from "@agboss/core";
import {
  TRANSPORT_PAUSE,
  TransportDelivery,
  TransportUser,
  channelTransportContract,
  type ChannelTransportContext,
  type ChannelTransportHarness,
  type TransportAnswer,
  type TransportChannel,
} from "@agboss/core/testing/contracts";
import { minutes } from "@agboss/core/units";
import { SlackChannel, slackWebhookListener, startSlackSocketMode } from "../src/index.js";
import { asTyped } from "../src/dispatch/slack-text.js";
import { FakeSlack } from "./support/fake-slack.js";
import { FakeSockets, settle } from "./support/fake-socket.js";
import { SIGNING_SECRET, clickPayload, formOf, signedRequest } from "./support/signed.js";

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

/** Told of an answer that may be recorded yet: the contract's `told()` is of answers refused, and this is none. */
const NOT_RECORDED = "Your answer was not recorded. Please press the button again.";

async function slackHarness({
  app,
  clock,
  channel: channelName,
}: ChannelTransportContext): Promise<ChannelTransportHarness> {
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
    channelName,
    allTenants: true,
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
  /** One round of Socket Mode: Slack delivers the payload to a connection of its own. */
  const deliver = async (payload: Record<string, unknown>): Promise<undefined> => {
    const sockets = new FakeSockets();
    const options = { api, sockets: sockets.factory, channelName, allTenants: true } as const;
    const handle = startSlackSocketMode(app, options);
    await settle();
    sockets.opened[0]?.hello();
    await settle();
    sockets.opened[0]?.receive({ envelope_id: "env-1", type: "interactive", payload });
    await handle.stop();
    return undefined;
  };
  /** The payload Slack holds: it is delivered again. */
  let held: Record<string, unknown> = {};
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
    handle: async ({ headers, body }) => {
      const { status } = await listener.handle({ headers, body });
      await listener.settled(); // its person was told
      return status;
    },
    natFree: (answer) => {
      nonce += 1;
      held = answerPayload(answer, `n${String(nonce)}`);
      return deliver(held);
    },
    natFreeAgain: () => deliver(held),
    told: () =>
      slack
        .callsTo("chat.postEphemeral")
        .map((call) => asTyped(String(call.body.text))) // as the person reads it
        .filter((text) => text !== NOT_RECORDED),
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
  harness: slackHarness,
});
