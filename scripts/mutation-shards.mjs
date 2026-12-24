/**
 * The mutation shards of this package (agbossjs/agboss#1213, as the stores'): each the money-path
 * modules it mutates and the tests that must kill them. Read by `stryker.config.mjs` (what to
 * mutate) and `vitest.mutation.config.ts` (what to run); `MUTATION_SHARD` picks one.
 * `timeoutMS`: 3 x the shard's dry-run overhead, 15 s: the dry run is about 2 s, and a mutant that spins the event loop must not cost minutes (agbossjs/agboss#1367).
 */
const WEBHOOK = "tests/slack-webhook.test.ts";
const ANSWERS = "tests/slack-answers.test.ts";
const MOUNT = "tests/slack-mount.test.ts";
const SOCKET = "tests/slack-socket-mode.test.ts";
const CONTRACT = "tests/slack-channel.contract.test.ts";
const REPORT = "tests/slack-inbound-report.test.ts";
const GROUPS = "tests/slack-groups.test.ts";
const NOT_NOW = "tests/slack-not-now.test.ts";

export const SHARDS = {
  // request signing and the replay window
  signing: {
    timeoutMS: 15_000,
    mutate: ["src/signing/*.ts"],
    tests: ["tests/slack-signature.test.ts", WEBHOOK, CONTRACT],
  },
  // what a click or a reply may answer: payload reading, binding to the pause, retry deduplication
  dispatch: {
    timeoutMS: 15_000,
    mutate: [
      "src/dispatch/*.ts",
      "src/support/once-ledger.ts",
      "src/support/services.ts",
      "src/support/pause-app.ts",
      "src/webhook/*.ts",
    ],
    tests: [
      WEBHOOK,
      ANSWERS,
      MOUNT,
      SOCKET,
      CONTRACT,
      REPORT,
      GROUPS,
      NOT_NOW,
      "tests/slack-inbound.test.ts",
      "tests/slack-typed-text.test.ts",
      "tests/slack-text.test.ts",
      "tests/slack-ledger-lookup.test.ts",
      "tests/slack-webhook-request.test.ts",
    ],
  },
  // the connection's state machine: ack, reconnect, refresh, stop
  socket: {
    timeoutMS: 15_000,
    mutate: ["src/socket/*.ts"],
    tests: [SOCKET, ANSWERS, CONTRACT, REPORT, NOT_NOW],
  },
  // the card, the Web API client and the notices' once-per-delivery edits
  channel: {
    timeoutMS: 15_000,
    mutate: [
      "src/channel/*.ts",
      "src/blocks/*.ts",
      "src/client/*.ts",
      "src/support/secret.ts",
      "src/support/time-limit.ts",
    ],
    tests: [
      "tests/slack-channel.test.ts",
      "tests/slack-api.test.ts",
      "tests/slack-card.test.ts",
      "tests/slack-card-fields.test.ts",
      GROUPS,
      CONTRACT,
    ],
  },
};

/** The shard `MUTATION_SHARD` names (default `signing`); a name of none fails. */
export function chosenShard() {
  const name = process.env.MUTATION_SHARD ?? "signing";
  const shard = SHARDS[name];
  if (shard === undefined)
    throw new Error(`MUTATION_SHARD: "${name}" is none of ${Object.keys(SHARDS).join(", ")}`);
  return { name, ...shard };
}
