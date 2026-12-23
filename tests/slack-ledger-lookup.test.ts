import { PauseStatus, type ListedPause, type PausesQuery } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { FakeTransportApp } from "@agboss/core/testing/contracts";
import { describe, expect, it } from "vitest";
import { DispatchOutcome, isSettled } from "../src/dispatch/dispatch-outcome.js";
import { findByExternalRef, findByPauseId } from "../src/dispatch/pause-lookup.js";
import { OnceLedger } from "../src/support/once-ledger.js";
import type { SlackPauseApp } from "../src/index.js";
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
    [DispatchOutcome.Ignored, false],
    [DispatchOutcome.Unknown, false],
    [DispatchOutcome.Failed, false],
  ])("%s is remembered: %s", (outcome, remembered) => {
    expect(isSettled(outcome)).toBe(remembered);
  });
});

/** An app that lists what it is given, and remembers the query. */
function listing(items: Partial<ListedPause>[]): { app: SlackPauseApp; queries: PausesQuery[] } {
  const [base] = new FakeApp().pauses;
  if (base === undefined) throw new Error("no base pause");
  const queries: PausesQuery[] = [];
  const services = new FakeTransportApp();
  const app: SlackPauseApp = {
    enqueueResume: () => Promise.resolve({}),
    resolve: (token) => services.resolve(token),
    listPauses: (query) => {
      queries.push(query ?? {});
      return Promise.resolve({ items: items.map((one) => ({ ...base, ...one })) });
    },
  };
  return { app, queries };
}

const REF = "C100:111.222";

describe("findByPauseId", () => {
  it("asks for the pause by id in every state, scoped to every tenant, and takes its tenant from the listing", async () => {
    const { app, queries } = listing([{ pauseId: PAUSE, tenantId: "t-found" }]);
    const found = await findByPauseId(app, { api }, PAUSE);
    expect(found).toMatchObject({ pauseId: PAUSE, tenantId: "t-found" });
    expect(queries).toStrictEqual([
      {
        allTenants: true,
        pauseId: PAUSE,
        includePauseIds: true,
        status: [
          PauseStatus.Pending,
          PauseStatus.Resolved,
          PauseStatus.Taken,
          PauseStatus.Cancelled,
        ],
      },
    ]);
  });

  it("scopes to the tenant the application names, and never trusts another pause in the answer", async () => {
    const { app, queries } = listing([{ pauseId: OTHER_PAUSE }]);
    expect(await findByPauseId(app, { api, resolveTenantId: () => TENANT }, PAUSE)).toBeUndefined();
    expect(queries[0]).toMatchObject({ tenantId: TENANT });
    expect(queries[0]).not.toHaveProperty("allTenants");
  });

  it("finds a closed pause too", async () => {
    const { app } = listing([{ pauseId: PAUSE, status: PauseStatus.Resolved }]);
    expect((await findByPauseId(app, { api }, PAUSE))?.pause.status).toBe(PauseStatus.Resolved);
  });
});

describe("findByExternalRef", () => {
  it("finds the one open pause of the message, across tenants, by a query for that ref", async () => {
    const { app, queries } = listing([{ pauseId: PAUSE, externalRef: REF }]);
    expect(await findByExternalRef(app, REF)).toMatchObject({ pauseId: PAUSE, tenantId: TENANT });
    expect(queries).toStrictEqual([{ allTenants: true, externalRef: REF, includePauseIds: true }]);
  });

  it("finds nothing for a closed pause, another message's pause, or a pause with no id shown", async () => {
    expect(
      await findByExternalRef(
        listing([{ externalRef: REF, status: PauseStatus.Resolved }]).app,
        REF,
      ),
    ).toBeUndefined();
    expect(await findByExternalRef(listing([{ externalRef: "C1:9.9" }]).app, REF)).toBeUndefined();
    expect(
      await findByExternalRef(listing([{ externalRef: REF, pauseId: undefined }]).app, REF),
    ).toBeUndefined();
    expect(await findByExternalRef(listing([]).app, REF)).toBeUndefined();
  });

  it("finds nothing when more than one open pause claims the message", async () => {
    const two = listing([
      { pauseId: PAUSE, externalRef: REF },
      { pauseId: OTHER_PAUSE, externalRef: REF },
    ]);
    expect(await findByExternalRef(two.app, REF)).toBeUndefined();
  });

  it("an open pause is found even after a closed one that shares the message", async () => {
    const mixed = listing([
      { pauseId: OTHER_PAUSE, externalRef: REF, status: PauseStatus.Cancelled },
      { pauseId: PAUSE, externalRef: REF },
    ]);
    expect((await findByExternalRef(mixed.app, REF))?.pauseId).toBe(PAUSE);
  });
});
