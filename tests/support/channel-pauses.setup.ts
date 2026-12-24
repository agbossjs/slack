import type { ChannelPause, ChannelPauseQuery } from "@agboss/core/channel-transport";
import type * as ChannelTransport from "@agboss/core/channel-transport";
import type { Page } from "@agboss/core";
import { vi } from "vitest";

/** A fake application of the tests: it says itself which pauses it has. */
export interface FakePauses {
  findPauses(query: ChannelPauseQuery): Promise<Page<ChannelPause>>;
}

const isFake = (app: object): app is FakePauses =>
  typeof Reflect.get(app, "findPauses") === "function";

// the core reads an application by the instance `createApp` or `testWith` made, so a fake answers for itself; every other
// one is read by the core's own functions (tests/real-application.test.ts and the transport contract)
vi.mock("@agboss/core/channel-transport", async (importOriginal) => {
  const core = await importOriginal<typeof ChannelTransport>();
  return {
    ...core,
    findChannelPauses: (app: object, query: ChannelPauseQuery) =>
      isFake(app) ? app.findPauses(query) : core.findChannelPauses(app, query),
    assertTakesChannelAnswers: (app: object, scope: { readonly isTenantNamed: boolean }) => {
      if (!isFake(app)) core.assertTakesChannelAnswers(app, scope);
    },
  };
});
