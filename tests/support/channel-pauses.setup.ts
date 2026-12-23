import type { ChannelPause, ChannelPauseQuery } from "@agboss/core/channel-transport";
import type * as ChannelTransport from "@agboss/core/channel-transport";
import type { ListedPause, Page } from "@agboss/core";
import { vi } from "vitest";

/** A fake application of the tests: it says itself which pauses it has. */
export interface FakePauses {
  findPauses(query: ChannelPauseQuery): Promise<Page<ChannelPause>>;
}

/** What the fake application of the core's transport contract lists, as the lookup gives it. */
export const channelPauses = ({ items }: Page<ListedPause>): Page<ChannelPause> => ({
  items: items.flatMap(({ pauseId, ...pause }) =>
    pauseId === undefined ? [] : [{ ...pause, pauseId }],
  ),
});

const isFake = (app: object): app is FakePauses =>
  typeof Reflect.get(app, "findPauses") === "function";

// the core finds a message's pauses by the application instance `createApp` or `testWith` made, so a fake answers for
// itself; every other application is read by the core's own lookup (tests/real-application.test.ts)
vi.mock("@agboss/core/channel-transport", async (importOriginal) => {
  const core = await importOriginal<typeof ChannelTransport>();
  return {
    ...core,
    findChannelPauses: (app: object, query: ChannelPauseQuery) =>
      isFake(app) ? app.findPauses(query) : core.findChannelPauses(app, query),
  };
});
