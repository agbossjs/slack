import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["@agboss/core/testing/setup", "./tests/support/channel-pauses.setup.ts"],
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules/**"],
    // a test that asserts nothing proves nothing (the core's #180)
    expect: { requireAssertions: true },
    testTimeout: 20_000,
  },
});
