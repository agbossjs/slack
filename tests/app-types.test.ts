import type { AnyTenantApp } from "@agboss/core";
import { describe, expect, it } from "vitest";
import type { SlackPauseApp } from "../src/index.js";

describe("what the package takes as an application", () => {
  it("an application of createApp, tenanted or not, is a SlackPauseApp", () => {
    const anyTenant = (app: AnyTenantApp): SlackPauseApp => app;
    expect(anyTenant).toBeTypeOf("function");
  });
});
