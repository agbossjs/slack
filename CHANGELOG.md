# Changelog

## [0.1.3] — 2026-12-17

### Added

- **The Slack channel and listeners** (agbossjs/slack#1, agbossjs/agboss#1520, #1561): `SlackChannel` posts a Block Kit approval card for a pause and keeps it true as the pause moves; `slackWebhookListener` takes signed HTTPS requests and `startSlackSocketMode` takes the same events over a WebSocket this process opens to Slack, so it needs no public URL. No `@slack/*` dependency: the package uses Node 22's `fetch`, `crypto` and `WebSocket`. Requests are verified (v0 HMAC over the raw bytes, constant time, a 5 minute replay window on the runtime clock) before their body is parsed, a click answers only the pause and the message it came from, and a retried delivery is applied once.
- **CI and the release workflow** (agbossjs/agboss#1535): `ci.yml` runs the check (static checks and the tests) and the mutation shards `signing`, `dispatch`, `socket` and `channel` incrementally; `mutation-nightly.yml` runs every shard cold. `release.yml` publishes `@agboss/slack` on a tag `slack-vX.Y.Z` with the `NPM_TOKEN` secret of the `npm` environment and npm provenance, after the release plan (the tag is the version, the core it is tested on is on npm and is the peer, the package is not private) and a green CI on that exact commit; pull requests that touch it run `npm publish --dry-run`.

### Changed

- **On `@agboss/core` 0.1.3** (agbossjs/slack#3, agbossjs/agboss#1565): the transport follows the core's contract and passes its `channelTransportContract`. Every notice edits the card named by `event.externalRef` (`<channelId>:<messageTs>`) once per delivery, on any pod; with no or an unparseable ref nothing is edited (a `slack.notice-without-card` debug log) and the delivery is not consumed. A send that `replaces` a pause takes the old card's buttons off only when this pod sent it. The listeners take `clock` and `logger` from `app.resolve` unless the options name their own.
- **The package is publishable**: no `private`, the peer dependency is `@agboss/core` `^0.1.3` (it was pinned exactly), the dev dependency is `@agboss/core` 0.1.3 from npm, and `package-lock.json` is committed.
