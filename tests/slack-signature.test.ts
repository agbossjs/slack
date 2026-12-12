import { describe, expect, it } from "vitest";
import { SLACK_REPLAY_WINDOW_MS, SignatureVerdict, verifySlackSignature } from "../src/index.js";
import { SIGNING_SECRET, signature } from "./support/signed.js";

const NOW = new Date("2026-01-05T09:00:00.000Z");
const EPOCH = NOW.getTime() / 1000;
const BODY = '{"type":"event_callback"}';

const verdictOf = (overrides: Partial<Parameters<typeof verifySlackSignature>[0]> = {}) =>
  verifySlackSignature({
    signingSecret: SIGNING_SECRET,
    timestamp: String(EPOCH),
    signature: signature(BODY, EPOCH),
    rawBody: BODY,
    now: NOW,
    ...overrides,
  });

describe("Slack request signing", () => {
  it("accepts the signature of v0:<timestamp>:<raw body>", () => {
    expect(verdictOf()).toBe(SignatureVerdict.Valid);
  });

  it("accepts the same bytes given as bytes", () => {
    expect(verdictOf({ rawBody: Buffer.from(BODY) })).toBe(SignatureVerdict.Valid);
  });

  it("refuses a body changed by one byte", () => {
    expect(verdictOf({ rawBody: `${BODY} ` })).toBe(SignatureVerdict.Mismatch);
  });

  it("refuses a signature made with another secret", () => {
    expect(verdictOf({ signature: signature(BODY, EPOCH, "another-secret") })).toBe(
      SignatureVerdict.Mismatch,
    );
  });

  it("refuses a signature made for another timestamp", () => {
    expect(verdictOf({ signature: signature(BODY, EPOCH - 1) })).toBe(SignatureVerdict.Mismatch);
  });

  it("refuses missing headers", () => {
    expect(verdictOf({ signature: undefined })).toBe(SignatureVerdict.Missing);
    expect(verdictOf({ timestamp: undefined })).toBe(SignatureVerdict.Missing);
  });

  it.each([
    "",
    "v1=abc",
    `v0=${"g".repeat(64)}`,
    `v0=${"a".repeat(63)}`,
    signature(BODY, EPOCH).toUpperCase(),
    `x${signature(BODY, EPOCH)}`,
    `${signature(BODY, EPOCH)}0`,
  ])("refuses a malformed signature %j", (bad) => {
    expect(verdictOf({ signature: bad })).toBe(SignatureVerdict.Malformed);
  });

  it.each(["", "abc", "-5", "1.5", "1e9", "1".repeat(13)])(
    "refuses a malformed timestamp %j",
    (bad) => {
      expect(verdictOf({ timestamp: bad })).toBe(SignatureVerdict.Malformed);
    },
  );

  it("keeps a request exactly at the edge of the 5 minute window and refuses one second past it", () => {
    const at = (offsetSeconds: number) => {
      const stamp = EPOCH + offsetSeconds;
      return verdictOf({ timestamp: String(stamp), signature: signature(BODY, stamp) });
    };
    expect(SLACK_REPLAY_WINDOW_MS).toBe(300_000);
    expect(at(-300)).toBe(SignatureVerdict.Valid);
    expect(at(300)).toBe(SignatureVerdict.Valid);
    expect(at(-301)).toBe(SignatureVerdict.Stale);
    expect(at(301)).toBe(SignatureVerdict.Stale);
  });

  it("reports a forged signature as a mismatch even when the timestamp is stale", () => {
    const stamp = EPOCH - 10_000;
    expect(verdictOf({ timestamp: String(stamp), signature: `v0=${"0".repeat(64)}` })).toBe(
      SignatureVerdict.Mismatch,
    );
  });
});
