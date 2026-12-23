import { defineConfig } from "vitest/config";
import { chosenShard } from "./scripts/mutation-shards.mjs";

/** The tests Stryker runs on one shard (`MUTATION_SHARD`, `scripts/mutation-shards.mjs`): that shard's own. */
const shard = chosenShard();

export default defineConfig({
  test: {
    setupFiles: ["@agboss/core/testing/setup", "./tests/support/channel-pauses.setup.ts"],
    include: [...shard.tests],
    exclude: ["node_modules/**"],
    expect: { requireAssertions: true },
    testTimeout: 5_000,
    hookTimeout: 5_000,
  },
});
