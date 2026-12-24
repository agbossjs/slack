/**
 * agbossjs/agboss#691 — the release plan refuses a tag while `.agboss-version.json` pins a commit of
 * the core (or another core than the devDependency): a release is tested on the published one.
 */
import { describe, expect, it } from "vitest";

const repo = new URL("../../", import.meta.url).pathname;

interface Pin {
  readonly source?: string;
  readonly frameworkSha: string;
  readonly version: string;
}
interface Problem {
  readonly problem: string;
  readonly isReleaseMoment: boolean;
}
const plan = (await import(`${repo}scripts/release/release-plan.mjs`)) as {
  readonly releaseProblemsOf: (input: {
    readonly tag: string | undefined;
    readonly pkg: Record<string, unknown>;
    readonly pin: Pin;
    readonly publishedCoreVersions: readonly string[];
  }) => readonly Problem[];
};

const releasePin: Pin = { source: "registry", frameworkSha: "a".repeat(40), version: "0.1.3" };
const ready = {
  name: "@agboss/slack",
  version: "0.1.3",
  peerDependencies: { "@agboss/core": "^0.1.3" },
  devDependencies: { "@agboss/core": "0.1.3" },
};
const problemsOf = (pin: Pin) =>
  plan.releaseProblemsOf({
    tag: undefined,
    pkg: ready,
    pin,
    publishedCoreVersions: ["0.1.3"],
  });

describe("the pin in the release plan", () => {
  it("a release pin of the devDependency's core is ready", () => {
    expect(problemsOf(releasePin)).toEqual([]);
  });

  it("a commit pin, or a pin of another core, is a problem of the release moment only", () => {
    expect(problemsOf({ ...releasePin, source: "commit" })).toEqual([
      {
        problem: expect.stringMatching(/takes @agboss\/core from commit.*--registry 0\.1\.3/u),
        isReleaseMoment: true,
      },
    ]);
    expect(problemsOf({ ...releasePin, version: "0.1.4" })).toEqual([
      {
        problem: ".agboss-version.json pins @agboss/core 0.1.4, not 0.1.3",
        isReleaseMoment: true,
      },
    ]);
  });
});
