import type { IncomingHttpHeaders } from "node:http";
import { VirtualClock } from "@agboss/core/testing";
import { FakeTransportApp } from "@agboss/core/testing/contracts";
import { bytes, megabytes, seconds, type Bytes } from "@agboss/core/units";
import { beforeEach, describe, expect, it } from "vitest";
import { slackWebhookListener } from "../src/index.js";
import { CHANNEL_NAME, FakeApp } from "./support/fake-app.js";
import { FakeSlack } from "./support/fake-slack.js";
import { settle } from "./support/fake-socket.js";
import { SIGNING_SECRET, clickPayload, formOf, signedRequest } from "./support/signed.js";

/** The raw-body listener `@agboss/core/http` mounts (agbossjs/agboss#1617). */
interface Mountable {
  readonly kind: "raw-body";
  readonly handle: (request: {
    readonly method: string;
    readonly url: string;
    readonly headers: IncomingHttpHeaders;
    readonly body: string;
  }) => Promise<{
    readonly status: number;
    readonly body?: string | undefined;
    readonly contentType?: string | undefined;
  }>;
  readonly maxBodyBytes?: Bytes;
  readonly settled?: () => Promise<void>;
}

let clock: VirtualClock;
let app: FakeApp;
let mounted: Mountable;

beforeEach(() => {
  clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
  app = new FakeApp(new FakeTransportApp(clock));
  mounted = slackWebhookListener(app, {
    api: new FakeSlack().api(clock),
    signingSecret: SIGNING_SECRET,
    channelName: CHANNEL_NAME,
  });
});

const click = () => {
  const { headers, body } = signedRequest(
    formOf(clickPayload()),
    Math.floor(clock.now().getTime() / 1000),
    "application/x-www-form-urlencoded",
  );
  return {
    method: "POST",
    url: "/slack",
    headers: headers as IncomingHttpHeaders,
    body: String(body),
  };
};

describe("the listener as @agboss/core/http mounts it", () => {
  it("is a raw-body listener that works taken apart, as an adapter may", async () => {
    const { kind, handle } = mounted;
    expect(kind).toBe("raw-body");
    expect((await handle(click())).status).toBe(200);
    expect(app.recorded).toHaveLength(1);
  });

  it("tells the adapter how much of a body to read: what the options say, else a megabyte", () => {
    expect(mounted.maxBodyBytes).toBe(megabytes(1));
    const options = {
      api: new FakeSlack().api(clock),
      signingSecret: SIGNING_SECRET,
      channelName: CHANNEL_NAME,
    };
    expect(slackWebhookListener(app, { ...options, maxBodyBytes: 100 }).maxBodyBytes).toBe(
      bytes(100),
    );
  });

  it("takes the first of a header's several values", async () => {
    const request = click();
    const several = Object.fromEntries(
      Object.entries(request.headers).map(([name, value]) => [name, [String(value), "other"]]),
    );
    expect((await mounted.handle({ ...request, headers: several })).status).toBe(200);
  });

  it("settled() waits for an answer still being recorded after its request was answered", async () => {
    let release: () => void = () => undefined;
    app.gate = new Promise<void>((resolve) => (release = resolve));
    const { handle, settled } = mounted;
    const pending = handle(click());
    await settle();
    await clock.advance(seconds(2.5));
    expect((await pending).status).toBe(503);
    let isDrained = false;
    const drained = settled?.().then(() => (isDrained = true));
    await settle();
    expect(isDrained).toBe(false);
    release();
    await drained;
    expect(app.recorded).toHaveLength(1);
  });
});
