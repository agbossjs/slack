import { describe, expect, it } from "vitest";
import { asTyped } from "../src/dispatch/slack-text.js";

describe("a message's text as the person typed it", () => {
  it.each([
    ["Smith &amp; Co", "Smith & Co"],
    ["a &lt; b &gt; c", "a < b > c"],
    ["<mailto:a@b.com|a@b.com>", "a@b.com"],
    ["<mailto:a@b.com>", "a@b.com"],
    ["<https://pay.example/1>", "https://pay.example/1"],
    ["<https://pay.example/?a=1&amp;b=2>", "https://pay.example/?a=1&b=2"],
    ["<http://example.com|example.com>", "example.com"],
    ["<tel:+4912345|+49 12345>", "+49 12345"],
    ["<tel:+4912345>", "+4912345"],
    ["<https://x.example|R&amp;D>", "R&D"],
    [
      '{"payee": "Smith &amp; Co", "mail": "<mailto:a@b.com|a@b.com>"}',
      '{"payee": "Smith & Co", "mail": "a@b.com"}',
    ],
  ])("%s", (wire, typed) => {
    expect(asTyped(wire)).toBe(typed);
  });

  it("each escape is decoded once: an entity the person typed stays what they typed", () => {
    expect(asTyped("&amp;amp;")).toBe("&amp;");
    expect(asTyped("&amp;lt;b&amp;gt;")).toBe("&lt;b&gt;");
    expect(asTyped("&lt;https://x.example|y&gt;")).toBe("<https://x.example|y>");
    expect(asTyped("<https://x.example|&amp;lt;>")).toBe("&lt;");
  });

  it("only Slack's three escapes are, and what stands for a person, a channel or a group stays", () => {
    const text = "&nbsp; &quot; <@U1> <@U1|bob> <#C1|general> <!channel> <!subteam^S1|@ops> a < b";
    expect(asTyped(text)).toBe(text);
  });

  it("strips mailto and tel prefixes only at the start of an address", () => {
    expect(asTyped("<https://example.com/?next=mailto:a@b.com>")).toBe(
      "https://example.com/?next=mailto:a@b.com",
    );
    expect(asTyped("<https://example.com/tel:123>")).toBe("https://example.com/tel:123");
  });
});
