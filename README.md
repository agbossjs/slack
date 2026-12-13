# @agboss/slack

Slack for [AGBoss](https://agboss.dev) pauses: Block Kit approval cards, signed HTTPS webhooks with replay protection, and Socket Mode that works behind NAT with no inbound port. No Slack SDK: the package uses Node 22's `fetch`, `crypto` and `WebSocket`. npm: `@agboss/slack`.

- `SlackChannel`: the `@Channel` transport. It posts a card with the buttons, keeps it true as the pause moves (closed, expired, extended, reassigned: one `chat.update` per `deliveryId`, on any pod, of the card the notice's `externalRef` names), and takes the old card's buttons off when a send `replaces` a pause.
- `slackWebhookListener(app, options)`: verifies `X-Slack-Signature` (v0 HMAC over the raw bytes, constant time, 5 minute window on the runtime clock), answers `url_verification`, and turns button clicks and threaded replies into `app.resume`.
- `startSlackSocketMode(app, options)`: the same, over a WebSocket this process opens to Slack (`apps.connections.open`). Envelopes are acknowledged at once; the connection reconnects with backoff and rolls over on `refresh_requested`.
- `SlackApiClient`: `chat.postMessage`, `chat.update`, `apps.connections.open`; waits out `Retry-After` on the runtime clock; its errors carry Slack's error code, never a token or a body.

It needs `@agboss/core` 0.1.3 (a peer dependency, pinned exactly) and Node 22.16+.

## Set up

Slack app scopes: `chat:write` (bot token `xoxb-…`), and for Socket Mode an app-level token `xapp-…` with `connections:write`. Subscribe to interactivity, and to `message.channels` / `message.groups` for threaded replies. For webhooks set the request URL to your route and keep the app's signing secret.

```ts
import { Channel } from "@agboss/core";
import { minutes } from "@agboss/core/units";
import {
  SlackApiClient,
  SlackChannel,
  slackWebhookListener,
  startSlackSocketMode,
} from "@agboss/slack";

const api = new SlackApiClient({
  botToken: () => process.env.SLACK_BOT_TOKEN ?? "",
  appToken: () => process.env.SLACK_APP_TOKEN ?? "", // Socket Mode only
  clock, // the application's runtime clock
});

@Channel({ name: "refund-slack", target: RefundApproval, ttl: minutes(10) })
class RefundSlack extends SlackChannel<typeof RefundApproval> {
  constructor() {
    super({ api, channel: "C0123456789" });
  }
}

// HTTPS: mount `handler` on the route Slack posts to, with the raw body and headers.
const webhook = slackWebhookListener(app, {
  signingSecret: () => process.env.SLACK_SIGNING_SECRET ?? "",
  channelName: "refund-slack",
});

// or NAT-free: no route, no public URL.
const socket = startSlackSocketMode(app, { api, channelName: "refund-slack" });

// shutdown: stop listening, let the answers settle, then close the application.
await socket.stop();
await webhook.settled();
await app.close();
```

`app` is the application (`createApp`, or the contract's `FakeTransportApp` in a test). The listeners take their `clock` and `logger` from it (`app.resolve(Clock)`, `app.resolve(Logger)`) unless the options name their own: the replay window and every wait are read on that clock. In production and under `testWith` it is the runtime's clock; an eval pins the business clock to an arbitrary date, so there pass `clock` (the runtime's) to keep the replay window on real time. The listener logs through the application's `Logger` (fixed codes and short facts, never a token, body or message text). The channel has no application to ask: its `logger` option defaults to silent.

A notice finds its card from `event.externalRef` (what `send` returned, `<channelId>:<messageTs>`), so any pod can edit it. A pause with no ref, or one that is not a card, is told to nobody: the notice edits nothing, and the channel says so at debug level (`slack.notice-without-card`). A send that `replaces` a pause takes the old card's buttons off only when this pod sent it; another pod's old card is edited by that pause's own `onPauseClosed`.

External tasks with their own answers pass `buttons` (each button names its `decision` on the server's side) to the channel and to both listeners.

## What it guarantees

- A request with a missing, malformed, wrong or stale signature is refused with 401 before its body is parsed. A secret that cannot be read refuses everything.
- A click answers only the pause it belongs to: its button is one the card offered, the pause is open and was asked through this channel (`channelName`), and the pause's `externalRef` is exactly the message the click came from (`<channelId>:<messageTs>`). The answer is the button's own decision, never one from the request. `allowedTeamIds` limits it to workspaces; the actor is `{ id: user.id, orgId: team.id }`, so the pause's `permitAnswer` decides who may answer.
- A Slack retry (`X-Slack-Retry-Num`) or a redelivered envelope is applied once. Two listeners (pods, or HTTP and Socket Mode together) racing for one pause are settled by the core: the second sees it closed.
- An answer slower than 2.5 seconds is acknowledged with 200 and finishes in the listener's in-flight set (`await webhook.settled()` before `app.close()`); a Socket Mode envelope is acknowledged on receipt.
- No token, signing secret, request body or message text is logged.

## Limits

- Slack has no idempotency key for `chat.postMessage`: a send the core repeats after a crash may post a second card. Within one process the card is sent once per pause.
- The dedupe memory of notices and payloads, and of the cards this pod sent, is per process and bounded (`memory`, default 2048). Across processes the edits are idempotent and the answer is single by the core.
- A Socket Mode envelope is acknowledged before its answer is applied, as Slack advises; an answer that then fails for a transient reason is logged (`slack.dispatch-failed`) and not redelivered.

## Development

`npm run check` runs root, format, suppressions, lint, types, knip and the tests. Tests need no network: Slack and its WebSocket are fakes, and the package passes the core's `channelTransportContract`. `MUTATION_SHARD=signing|dispatch|socket|channel npm run test:mutation` runs Stryker on one shard.

Apache-2.0.
