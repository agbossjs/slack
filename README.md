# @agboss/slack

**Version 0.1.3 · Released 2026-12-17 · Maintained by [Pavel Ravvich](https://github.com/PavelRavvich)** · [What changed in 0.1.3](https://github.com/agbossjs/slack/blob/slack-v0.1.3/CHANGELOG.md)

## What is @agboss/slack?

`@agboss/slack` is the Slack transport for [AGBoss](https://github.com/agbossjs/agboss), a typed language for agent harnesses (HarnessDSL) embedded in TypeScript and compiled to LangGraph. When an agent run pauses for a person (a tool approval or an external task), version 0.1.3 posts a Block Kit card to a Slack channel and turns the click or the threaded reply back into the pause's answer. It has no Slack SDK: it uses Node 22's `fetch`, `crypto` and `WebSocket`.

What the package exports:

- **`SlackChannel`**: the `@Channel` transport. It posts the card, then edits it as the pause moves (closed, about to expire, deadline changed, reassigned, answer not taken, join failed).
- **`slackWebhookListener(app, options)`**: takes Slack's signed HTTPS requests and answers pauses through `app.enqueueResume`.
- **`startSlackSocketMode(app, options)`**: the same, over a WebSocket this process opens to Slack, so it needs no public URL.
- **`SlackApiClient`**: `chat.postMessage`, `chat.update` and `apps.connections.open`, with `Retry-After` waits.

## What is new in @agboss/slack 0.1.3?

`@agboss/slack` 0.1.3 is the first release of the package: it is not on npm before this version, so there is nothing to upgrade from. It implements the `@agboss/core` 0.1.3 transport contract and passes the core's `channelTransportContract` through both the webhook and Socket Mode. The full list is in the [changelog](https://github.com/agbossjs/slack/blob/slack-v0.1.3/CHANGELOG.md).

- **Cards by reference:** a notice edits the message named by the pause's `externalRef` (`<channelId>:<messageTs>`), once per delivery, on any pod.
- **Bound answers:** a click answers only the pause and the message it came from.
- **Release:** published from a tag `slack-v0.1.3` by [`release.yml`](https://github.com/agbossjs/slack/blob/slack-v0.1.3/.github/workflows/release.yml) with npm provenance.

## How do I install @agboss/slack?

`@agboss/slack` installs from npm next to `@agboss/core`. Version 0.1.3 declares the peer dependency `@agboss/core` `^0.1.3`, has no other runtime dependency, and runs on Node.js 22.16 or newer, as its [`package.json`](https://github.com/agbossjs/slack/blob/slack-v0.1.3/package.json) states.

```sh
npm install @agboss/core @agboss/slack
```

## How do I set up the Slack app for @agboss/slack?

The Slack app needs a bot token and a way to deliver clicks. Pick the HTTPS webhook or Socket Mode; one application can run both, because the core records a single answer per pause.

- **Bot token:** `xoxb-…` with the scope `chat:write`, for the card and its edits; for pauses of a group also `channels:read`, `groups:read` or `usergroups:read`.
- **Interactivity:** switch it on so that button clicks are sent to you.
- **Threaded replies:** subscribe to `message.channels` and `message.groups` (the Events API) to take a reply in a card's thread as a free-text answer.
- **Webhook:** set the request URL to your route and keep the app's signing secret.
- **Socket Mode:** an envelope whose answer could not be recorded is not acknowledged and is logged (`slack.dispatch-failed`). Slack may send an event again; for a click, the person is asked to press again.

## How do I post an approval card and take the answer?

You declare the approval target and a `@Channel` class that extends `SlackChannel`, then give the application a listener. `@agboss/slack` 0.1.3 posts the card from `send`, and the listener records the click with `app.enqueueResume`. The example below was type-checked against the package's exports for 0.1.3.

```ts
import { setTimeout } from "node:timers/promises";
import { Channel, PauseRespondent, ToolApproval } from "@agboss/core";
import { Text } from "@agboss/core/dto";
import { minutes } from "@agboss/core/units";
import { SlackApiClient, SlackChannel, type SlackClock } from "@agboss/slack";

class RefundDto {
  @Text({ prompt: "the order to refund" })
  orderId!: string;
}

@ToolApproval({
  name: "refund-approval",
  description: "A manager approves every refund",
  input: RefundDto,
  respondent: PauseRespondent.Owner,
  timeout: minutes(10),
})
export class RefundApproval {}

// the runtime's time: the replay window and the Retry-After waits are read on it
const clock: SlackClock = {
  now: () => new Date(),
  // the signal ends a wait nobody needs any more: a call's time limit once Slack has answered
  sleep: (delay, signal) => setTimeout(delay, undefined, { signal }).catch(() => undefined),
};

export const api = new SlackApiClient({
  botToken: () => process.env.SLACK_BOT_TOKEN ?? "",
  appToken: () => process.env.SLACK_APP_TOKEN ?? "", // Socket Mode only
  clock,
});

@Channel({
  name: "refund-slack",
  description: "Posts the refund approval to #refunds",
  target: RefundApproval,
  ttl: minutes(10),
})
export class RefundSlack extends SlackChannel<RefundApproval> {
  constructor() {
    super({ api, channel: "C0123456789" });
  }
}
```

## How do I receive clicks over HTTPS?

`slackWebhookListener(app, options)` returns `{ kind: "raw-body", handle, maxBodyBytes, settled }`: `handle` for the route Slack posts to, and `settled()` for shutdown. It is the listener `@agboss/core/http` takes in `webhooks`, so an application served by it needs no route of its own. Pass the raw body, as it came: the signature covers those bytes, so a re-serialized JSON fails it. The listener answers Slack's `url_verification` challenge, so the same route can be the interactivity and the Events API URL.

```ts
import {
  slackWebhookListener,
  type SlackApiClient,
  type SlackPauseApp,
  type SlackWebhookRequest,
  type SlackWebhookResponse,
} from "@agboss/slack";

export function mountSlackRoute(
  app: SlackPauseApp,
  api: SlackApiClient,
): {
  route: (request: SlackWebhookRequest) => Promise<SlackWebhookResponse>;
  close: () => Promise<void>;
} {
  const webhook = slackWebhookListener(app, {
    api, // tells a person, in a message only they see, why their answer was not taken
    signingSecret: () => process.env.SLACK_SIGNING_SECRET ?? "",
    channelName: "refund-slack", // the @Channel name, required: only pauses asked through it are answered
  });
  return {
    route: (request) => webhook.handle(request),
    close: () => webhook.settled(), // await it before app.close()
  };
}
```

An answer is recorded with `app.enqueueResume` and acknowledged once it is durable; an instance that runs work (`ExecutionRole.All` or `Worker`) continues the run, so an `Ingress` instance can take answers. Both listeners throw at the start on an instance whose recorded answers nobody would continue (the core's `assertTakesChannelAnswers`); there is no fallback to `app.resume`. Keep at least one instance that runs work, or recorded answers wait for it.

## How do I receive clicks without a public URL?

`startSlackSocketMode(app, options)` opens the connection from this process to Slack, so it needs no inbound port and works behind NAT. It acknowledges an envelope once its answer is recorded or can never be, reconnects with a growing pause (1 second, doubling to 30), opens the replacement before closing the old socket when Slack asks for a `refresh_requested`, and gives up on a socket that sends no `hello` within 10 seconds ([`socket-supervisor.ts`](https://github.com/agbossjs/slack/blob/slack-v0.1.3/src/socket/socket-supervisor.ts)).

```ts
import { startSlackSocketMode, type SlackApiClient, type SlackPauseApp } from "@agboss/slack";

export async function listenOverSocketMode(app: SlackPauseApp, api: SlackApiClient) {
  const socket = startSlackSocketMode(app, { api, channelName: "refund-slack" });
  // shutdown: stop listening, let the answers settle, then close the application
  await socket.stop();
}
```

## Which requests does @agboss/slack refuse?

`@agboss/slack` checks every webhook request before it reads the body, and fails closed. The table lists the status each case gets; the limits are constants of [`slack-signature.ts`](https://github.com/agbossjs/slack/blob/slack-v0.1.3/src/signing/slack-signature.ts) and [`slack-webhook.ts`](https://github.com/agbossjs/slack/blob/slack-v0.1.3/src/webhook/slack-webhook.ts).

| Case                                                                                                                       | Status |
| -------------------------------------------------------------------------------------------------------------------------- | ------ |
| Body larger than 1 MiB (`maxBodyBytes`), checked first                                                                     | 413    |
| Signature missing, malformed, wrong, or timestamp more than 5 minutes (`SLACK_REPLAY_WINDOW_MS`) from the runtime clock    | 401    |
| Signed body that is not a readable payload                                                                                 | 400    |
| The signing secret cannot be read, or the answer could not be recorded                                                     | 500    |
| The answer is not recorded within `ackWithin` (2.5 seconds); it goes on, and Slack's retry joins it                        | 503    |
| Anything else that is signed: an answer recorded, a retry, a refusal no retry can change, an answer let go after 5 minutes | 200    |

## How does @agboss/slack bind a click to its pause?

A click answers one pause and nothing else. The listener finds the pause by the id the button carries, then requires that the button is one the card offered and the pause was asked through the channel named by `channelName` (when set). It also requires that the pause's `externalRef` equals the message the click came from. The decision is the button's own, set on the server; no request can supply one.

- **Who answers:** the actor is `{ id: user.id, orgId: <the user's own team> }`, always the person Slack verified. A click whose user has no team is refused. A reply that names no team counts as the workspace's only where Slack says that the channel is not shared with another one (`is_ext_shared_channel: false`); anywhere else it is ignored. When the pause names assignees, only one of them may answer it, unless the target's `permitAnswer` decides otherwise. A plain text in `assign` is a person, by their Slack user id; a channel or a user group is `{ group }` (see below). `allowedTeamIds` limits the listener to workspaces, and an envelope team that differs from the user's team is refused.
- **Which pause:** the one whose card is exactly the message that was clicked or replied to, found with the core's `findChannelPauses`. Give the listener the application that `createApp` returned, not an object that wraps it: the lookup works on the instance. `app.listPauses` masks a card's reference by the application's PII policies, and a message's `ts` reads like a phone number.
- **Retries:** a Slack retry (`X-Slack-Retry-Num`) or a redelivered envelope is applied once; two listeners racing for one pause are settled by the core, and the second sees it closed.
- **Only what the person typed is a reply:** the quotes and code blocks above the words and the mention of the bot the message opens with are left out, because the card itself shows a line that would answer it, and the content of a forwarded message is never read. A quote or a code block below the words may take them back, so such a reply is no answer. Write a value as plain text: one in a code block is not read. The person is told in both cases.
- **What the person is told:** an answer that is not taken is explained in a message only that person sees (`chat.postEphemeral`, scope `chat:write`): the request is already answered or closed, it is on hold, they may not answer it, the reply cannot be read (with what the pause waits for, when the core knows it), or the pause does not take that answer. No text to the person names who answered. That a request is closed is told once for a person and a card, and only for a click: a message in the thread of a closed card gets no word, because Slack does not say which message it answers.
- **An answer that failed:** the store may be down, `permitAnswer` or a directory may fail, or during a rolling deployment the pause's channel may be another build's. It gets a 500, never a 200. A reply is sent again by Slack, so its person reads "We could not check your answer yet. We keep trying for a few minutes and it may still count; you need not answer again." A click never is, so its person is told at once to look at the card before they answer again. Five minutes after the answer was given (the core's `ANSWER_RETRY_FOR`, by Slack's own time of it), or at Slack's last repeat, it is let go: a 200, `slack.answer-unconfirmed` in the log as an error, and the person reads "We could not confirm your answer. Look at the card before you answer again." No text says that the answer was not recorded, because a store may fail after its write. A message that cannot be sent is logged as `slack.tell-failed`.
- **Slow answers:** an answer not recorded within 2.5 seconds (`ackWithin`) gets a 503, never a 200, and finishes in the listener's in-flight set.
- **Logs:** no token, signing secret, request body or message text is logged.

## How do I assign a pause to a Slack channel or a user group?

Return `{ group: "<id>" }` from the target's `assign`: a channel's id (`C…`, `G…`) or a user group's (`S…`), never its name. Everybody in it may answer, and the card names it.

```ts
import { ExternalTask, PauseRespondent, type PauseAssignee } from "@agboss/core";
import { Bool, Text } from "@agboss/core/dto";
import { hours } from "@agboss/core/units";

class PayoutDto {
  @Text({ prompt: "the payout id" })
  payoutId!: string;
}

class PayoutDecisionDto {
  @Bool({ prompt: "whether the payout is made" })
  approved!: boolean;
}

@ExternalTask({
  name: "payout-external-task",
  description: "Finance approves a payout",
  input: PayoutDto,
  output: PayoutDecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
export class PayoutTask {
  assign(): readonly PauseAssignee[] {
    return [{ group: "S0123456789" }, "U0123456789"]; // a user group, and one person
  }
}
```

- **When it is checked:** at the time of the answer, with `conversations.members` or `usergroups.users.list`; nothing is remembered between two answers. The bot needs `channels:read` (`groups:read` for a private channel it is in) or `usergroups:read`. Slack is asked only when the pause names a group. A channel with too many members to read within two seconds confirms nobody: assign a user group instead.
- **When Slack does not confirm it:** a lookup that fails, is rate limited, lacks the scope or takes more than 2 seconds is no membership. Nothing is recorded, the person is told that it could not be checked, and the log has `slack.membership-unchecked` with Slack's error code (`missing_scope`). A person the pause names themselves may answer all the same.
- **A pause that names nobody:** whoever can act in the channel of its card may answer it, guests included. In a Slack Connect channel that is people of other organisations too, unless `teamId` or `allowedTeamIds` keeps them out. Only assignees, people or groups, limit it (or the target's `permitAnswer`). That holds between tenants too: tenants whose cards go to one channel share the people who can answer.
- **Who reads the card:** everybody in the channel, with the pause's input as far as the core did not mask it.
- **A public channel:** whoever joins it is a member and may answer. Assign a private channel, a user group or named people to limit it. A Slack Connect channel has members of other organisations too: `teamId`, or an `orgId` beside the group, keeps them out.
- **One workspace:** `teamId` of `SlackChannel` is the one workspace whose people may answer. The core refuses anybody else, and a pause whose assignees name another `orgId` fails at the ask. Without it an assignee's `orgId` is compared with the workspace the payload names.
- **Many tenants:** in an application with a `tenantContext`, give the listener `allTenants: true`; the pause found says whose it is. Without it the listener does not start (`[channel.tenant-not-named]`). `resolveTenantId` may name the tenant a pause must be of as well: an answer to another tenant's pause is then not taken.

## How does @agboss/slack keep a card true?

`SlackChannel` edits the card named by `event.externalRef`, which `send` returned as `<channelId>:<messageTs>`, once per `deliveryId`, so any pod can do it. A notice with no usable ref edits nothing and logs `slack.notice-without-card` at debug level: the card is never searched for or guessed. A send that `replaces` a pause takes the old card's buttons off only when this pod sent that card; another pod's old card is edited by that pause's own `onPauseClosed`.

- **What it shows:** the first 10 fields of the pause's input, one line each, a value cut at 300 characters. A card that leaves fields out says how many ("and 2 more fields not shown"). Text of the input is escaped, so it cannot mention a person or a channel.
- **A missing input:** the ask of the core's `HoldMissingInputTask` has one line per missing field, with what it means, and says what to write in the thread (the core's own `expectedReply`: a plain value, or a JSON object of the missing fields). It has no Approve / Reject, because it needs a value. The core reads such a reply without a model.
- **Titles and buttons:** `title` and `buttons` options change the card's title and its answers; an `@ExternalTask` lists its own `buttons`, which are passed to the channel and to both listeners.
- **Where it posts:** `channel` is a Slack channel or user id, or a function of whom the pause is for (`assignees`, `assigneeGroups`, `assigneeOrgId`).

## Which clock and logger does @agboss/slack use?

The listeners take `clock` and `logger` from the application (`app.resolve(Clock)` and `app.resolve(Logger)`) unless the options name their own. The replay window and every wait are read on that clock. Under `testWith` and in production it is the runtime's clock; an eval pins the business clock to an arbitrary date, so there pass `clock` explicitly. `SlackChannel` has no application to ask, so its `logger` option defaults to silent.

## Which metrics and traces does @agboss/slack report?

Both listeners tell the application's meter of each delivery once, through the core's `reportChannelInbound`: the channel (`channelName`; the core counts a name the application did not declare as `unknown`), the transport (`webhook` or `socket`), the outcome and the seconds from its arrival until its answer settled. No payload, id or person is reported, and an application without a `meterProvider` records nothing.

| Outcome        | Deliveries                                                                                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accepted`     | The answer was recorded, whatever the run does later                                                                                                                                                    |
| `duplicate`    | A retry of a payload this process has handled or is handling, or a pause already answered                                                                                                               |
| `ignored`      | Nothing to answer: the URL challenge, another event, an unknown pause or button, a pause closed otherwise than by an answer, an answer the pause does not take, an unreadable body, a body over the cap |
| `unauthorized` | A signature, workspace, message or person that is refused                                                                                                                                               |
| `failed`       | A failure of the application or of reading the signing secret                                                                                                                                           |

A `traceparent` (and `tracestate`) header on a webhook request is handed to `app.enqueueResume` as `traceContext`, so the resume joins that trace. Slack sends none itself; a proxy or collector in front of the route may. Socket Mode envelopes carry no HTTP headers, so they have none.

## What are the limits of @agboss/slack?

`@agboss/slack` 0.1.3 keeps its memory in the process and relies on the core for what must hold across pods, so a few things are by design. Each limit below is a constant or an option in the source, and none of them is hidden by a retry.

- **Repeated sends:** Slack has no idempotency key for `chat.postMessage`, so a send the core repeats after a crash may post a second card. Within one process the card is sent once per pause.
- **Memory:** the dedupe memory of notices and payloads, and of the cards this pod sent, is per process and bounded (`memory`, default 2048). Across processes the edits are idempotent and the answer is single by the core, but a person may read the same words twice.
- **A message edited or deleted meanwhile:** a reply counts as Slack first delivered it. When its delivery failed and is repeated, the package does not ask whether the person has edited or deleted it since.
- **Socket Mode:** an envelope is acknowledged once its answer is recorded or can never be. One whose answer fails for a transient reason is not acknowledged and is logged (`slack.dispatch-failed`), so Slack may deliver it again, for five minutes after the answer was given.
- **When Slack's repeats are used up:** Slack repeats a message event three times (almost at once, after a minute, after five) and a click never. At the last repeat an answer that still fails is let go, and the person is told to look at the card. This package keeps no copy: the pause stays open unless the answer was recorded after all, and its card can still be answered. If the last repeat never reaches this process, the person has only the first text.
- **Rate limits:** `SlackApiClient` waits out a 429's `Retry-After` (at most 60 seconds) on the runtime clock and retries up to `maxRateLimitRetries` times (default 3).
- **Time limit:** a Web API request that Slack does not answer within 30 seconds (`timeout`) fails with the code `timeout`. A `chat.postMessage` may have landed all the same, so the core's repeated send may post a second card.

## How is @agboss/slack tested?

The tests need no network: Slack's Web API, its WebSocket and the application are fakes, and the package passes the core's `channelTransportContract` through the webhook and through Socket Mode. The [CI workflow](https://github.com/agbossjs/slack/blob/slack-v0.1.3/.github/workflows/ci.yml) runs `npm run check` (root allowlist, format, suppressions, lint, types, knip, the tests) and four mutation shards (`signing`, `dispatch`, `socket`, `channel`) defined in [`mutation-shards.mjs`](https://github.com/agbossjs/slack/blob/slack-v0.1.3/scripts/mutation-shards.mjs), each required to kill or justify every mutant.

```sh
npm ci
npm run check
MUTATION_SHARD=signing npm run test:mutation
```

## What license does @agboss/slack use?

`@agboss/slack` 0.1.3 is released under the [Apache-2.0 license](https://github.com/agbossjs/slack/blob/slack-v0.1.3/LICENSE), the license declared in its `package.json`, and the same one as `@agboss/core`. The license file ships in the npm tarball.
