# CLAUDE.md — @agboss/slack

Slack transport for AGBoss pauses (agbossjs/slack#1): Block Kit cards, signed webhooks, Socket Mode.
No Slack SDK; Node 22 `fetch`, `crypto`, `WebSocket`. It implements the core's channel contract and
passes its `channelTransportContract`; it never changes the core.

## Commands

- `npm run check:static` — root allowlist, format, suppressions (budget 0), lint, types, knip.
- `npx vitest run --maxWorkers=2` — the tests (no network: fake Slack, fake WebSocket, fake app).
- `MUTATION_SHARD=<shard> npm run test:mutation` — Stryker on a shard of `scripts/mutation-shards.mjs`.

## Rules

- Import only `@agboss/core` public entries; its testing kit is for `tests/` only.
- The core's limits: 200 lines per file, 50 per function, complexity 10; no `eslint-disable`,
  `@ts-ignore`, `as any`, `as unknown as`. Time only from the injected runtime clock.
- Security (payment-grade): the signature is checked on the raw bytes before parsing, fail closed;
  a click is bound to its pause (button, open pause, channel name, externalRef = the clicked message);
  never log a token, secret, body or message text.
- A notice edits the card of `event.externalRef` and nothing else: no ref, no edit (debug log); never a search or a guess. Clock and logger of a listener come from `app.resolve` unless an option overrides them.
- `@agboss/core`: `devDependencies` pins the published version exactly (from npm, never a tarball); `peerDependencies` is `^` of it (`scripts/release/release-plan.mjs` checks both).
