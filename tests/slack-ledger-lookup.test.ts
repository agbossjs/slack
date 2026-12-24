import { PauseStatus } from "@agboss/core";
import type { ChannelPause, ChannelPauseQuery } from "@agboss/core/channel-transport";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { DispatchOutcome, isSettled } from "../src/dispatch/dispatch-outcome.js";
import {
  findByExternalRef,
  findByPauseId,
  TenantNotResolvedError,
} from "../src/dispatch/pause-lookup.js";
import { OnceLedger } from "../src/support/once-ledger.js";
import { FakeSlack } from "./support/fake-slack.js";
import { FakeApp, PAUSE, OTHER_PAUSE, TENANT } from "./support/fake-app.js";

const keepAll = (): boolean => true;
const api = new FakeSlack().api(new VirtualClock());

describe("OnceLedger", () => {
  it("runs one piece of work per key, and shares a running one", async () => {
    const ledger = new OnceLedger<number>(10);
    let runs = 0;
    const work = (): Promise<number> => Promise.resolve((runs += 1));
    const [a, b] = await Promise.all([
      ledger.run("k", work, keepAll),
      ledger.run("k", work, keepAll),
    ]);
    expect([a, b, await ledger.run("k", work, keepAll), runs]).toStrictEqual([1, 1, 1, 1]);
  });

  it("forgets a result that is not worth keeping, and a failure, so they run again", async () => {
    const ledger = new OnceLedger<number>(10);
    let runs = 0;
    const work = (): Promise<number> => Promise.resolve((runs += 1));
    await ledger.run("k", work, () => false);
    expect(await ledger.run("k", work, () => false)).toBe(2);
    const failing = (): Promise<number> => Promise.reject(new Error("boom"));
    await expect(ledger.run("f", failing, keepAll)).rejects.toThrow("boom");
    expect(await ledger.run("f", work, keepAll)).toBe(3);
    expect(await ledger.run("f", work, keepAll)).toBe(3);
  });

  it("keeps exactly `capacity` keys and drops the oldest first", async () => {
    const ledger = new OnceLedger<string>(2);
    const runs: string[] = [];
    const run = (key: string): Promise<string> =>
      ledger.run(key, () => Promise.resolve((runs.push(key), key)), keepAll);
    await run("a");
    await run("b");
    await run("a");
    expect(runs).toStrictEqual(["a", "b"]);
    await run("c");
    await run("b");
    await run("a");
    expect(runs).toStrictEqual(["a", "b", "c", "a"]);
    await run("b");
    expect(runs).toStrictEqual(["a", "b", "c", "a", "b"]);
  });
});

describe("isSettled", () => {
  it.each([
    [DispatchOutcome.Resumed, true],
    [DispatchOutcome.Duplicate, true],
    [DispatchOutcome.Forbidden, true],
    [DispatchOutcome.NotTaken, true],
    [DispatchOutcome.Closed, true],
    [DispatchOutcome.Ignored, false],
    [DispatchOutcome.Unknown, false],
    [DispatchOutcome.Failed, false],
  ])("%s is remembered: %s", (outcome, remembered) => {
    expect(isSettled(outcome)).toBe(remembered);
  });
});

/** An app whose lookup finds what it is given, and remembers the query. */
function finding(items: Partial<ChannelPause>[]): { app: FakeApp; queries: ChannelPauseQuery[] } {
  const app = new FakeApp();
  const [base] = app.pauses;
  if (base === undefined) throw new Error("no base pause");
  const queries: ChannelPauseQuery[] = [];
  app.findPauses = (query) => {
    queries.push(query);
    return Promise.resolve({ items: items.map((one) => ({ ...base, ...one })) });
  };
  return { app, queries };
}

const REF = "C100:111.222";
const channelName = "refund-slack";

describe("findByPauseId", () => {
  it("asks for the pause by its id, whoever's it is, and takes its tenant from what it finds", async () => {
    const { app, queries } = finding([{ pauseId: PAUSE, tenantId: "t-found" }]);
    const found = await findByPauseId(app, { api, channelName }, PAUSE);
    expect(found).toMatchObject({ pauseId: PAUSE, tenantId: "t-found" });
    expect(queries).toStrictEqual([{ pauseId: PAUSE, channel: channelName }]);
  });

  it("scopes to the tenant the application names, and never trusts another pause in the answer", async () => {
    const { app, queries } = finding([{ pauseId: OTHER_PAUSE }]);
    expect(
      await findByPauseId(app, { api, channelName, resolveTenantId: () => TENANT }, PAUSE),
    ).toBeUndefined();
    expect(queries).toStrictEqual([{ pauseId: PAUSE, channel: channelName, tenantId: TENANT }]);
  });

  it("finds a closed pause too", async () => {
    const { app } = finding([{ pauseId: PAUSE, status: PauseStatus.Resolved }]);
    expect((await findByPauseId(app, { api, channelName }, PAUSE))?.status).toBe(
      PauseStatus.Resolved,
    );
  });
});

describe("findByExternalRef", () => {
  it("finds the one open pause of the message, across tenants, by a query for that ref", async () => {
    const { app, queries } = finding([{ pauseId: PAUSE, externalRef: REF }]);
    expect(await findByExternalRef(app, { api, channelName }, REF)).toMatchObject({
      pauseId: PAUSE,
      tenantId: TENANT,
    });
    expect(queries).toStrictEqual([{ externalRef: REF, channel: channelName }]);
  });

  it("finds nothing for a closed pause, or another message's pause", async () => {
    expect(
      await findByExternalRef(
        finding([{ externalRef: REF, status: PauseStatus.Resolved }]).app,
        { api, channelName },
        REF,
      ),
    ).toBeUndefined();
    expect(
      await findByExternalRef(finding([{ externalRef: "C1:9.9" }]).app, { api, channelName }, REF),
    ).toBeUndefined();
    expect(
      await findByExternalRef(
        finding([]).app,
        { api, channelName, resolveTenantId: () => TENANT },
        REF,
      ),
    ).toBeUndefined();
  });

  it("finds nothing when more than one open pause claims the message", async () => {
    const two = finding([
      { pauseId: PAUSE, externalRef: REF },
      { pauseId: OTHER_PAUSE, externalRef: REF },
    ]);
    expect(await findByExternalRef(two.app, { api, channelName }, REF)).toBeUndefined();
  });

  it("an open pause is found even after a closed one that shares the message", async () => {
    const mixed = finding([
      { pauseId: OTHER_PAUSE, externalRef: REF, status: PauseStatus.Cancelled },
      { pauseId: PAUSE, externalRef: REF },
    ]);
    expect((await findByExternalRef(mixed.app, { api, channelName }, REF))?.pauseId).toBe(PAUSE);
  });

  it("wraps resolveTenantId failures with message and cause", async () => {
    const { app } = finding([{ pauseId: PAUSE, externalRef: REF }]);
    const boom = new Error("lookup down");
    let caught: unknown;
    try {
      await findByExternalRef(
        app,
        { api, channelName, resolveTenantId: () => Promise.reject(boom) },
        REF,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TenantNotResolvedError);
    expect(caught).toMatchObject({
      name: "TenantNotResolvedError",
      message: "resolveTenantId failed",
      cause: boom,
    });
  });
});
