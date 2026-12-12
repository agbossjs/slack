import { describe, expect, it } from "vitest";
import { headerOf, payloadOf } from "../src/webhook/webhook-request.js";
import { clickPayload, formOf } from "./support/signed.js";

const FORM = { "content-type": "application/x-www-form-urlencoded" };

describe("headerOf", () => {
  it("finds a header whatever the case of its name, and none that is absent", () => {
    const request = { headers: { "X-Slack-Signature": "v0=a", other: "b" }, body: "" };
    expect(headerOf(request, "x-slack-signature")).toBe("v0=a");
    expect(headerOf(request, "x-slack-request-timestamp")).toBeUndefined();
  });
});

describe("payloadOf", () => {
  it("reads a form's payload field, from text or from bytes", () => {
    const body = formOf(clickPayload());
    expect(payloadOf({ headers: FORM, body }).kind).toBe("inbound");
    expect(payloadOf({ headers: FORM, body: new TextEncoder().encode(body) }).kind).toBe("inbound");
    expect(
      payloadOf({ headers: { "Content-Type": `${FORM["content-type"]}; charset=utf-8` }, body })
        .kind,
    ).toBe("inbound");
  });

  it("reads JSON for anything that is not a form, and does not read a form as JSON", () => {
    const json = JSON.stringify({ type: "event_callback" });
    expect(payloadOf({ headers: {}, body: json }).kind).toBe("inbound");
    expect(payloadOf({ headers: FORM, body: json }).kind).toBe("unreadable");
    expect(payloadOf({ headers: {}, body: formOf(clickPayload()) }).kind).toBe("unreadable");
  });

  it("is unreadable without a payload field, with unparsable JSON, or with a payload that is no object", () => {
    expect(payloadOf({ headers: FORM, body: "other=1" }).kind).toBe("unreadable");
    expect(payloadOf({ headers: FORM, body: "payload=%7Bnot" }).kind).toBe("unreadable");
    expect(payloadOf({ headers: {}, body: "[1]" }).kind).toBe("unreadable");
  });

  it("answers a url_verification challenge, but only when it has one", () => {
    expect(
      payloadOf({ headers: {}, body: '{"type":"url_verification","challenge":"c1"}' }),
    ).toStrictEqual({
      kind: "challenge",
      challenge: "c1",
    });
    expect(payloadOf({ headers: {}, body: '{"type":"url_verification"}' }).kind).toBe("inbound");
    expect(
      payloadOf({ headers: {}, body: '{"type":"event_callback","challenge":"c1"}' }).kind,
    ).toBe("inbound");
  });
});
