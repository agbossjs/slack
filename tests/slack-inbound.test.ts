import { describe, expect, it } from "vitest";
import { errorName } from "../src/support/logger.js";
import { inboundOf } from "../src/dispatch/slack-inbound.js";
import { ANSWERED_AT, clickPayload, replyEvent } from "./support/signed.js";

const without = (payload: Record<string, unknown>, path: string[]): Record<string, unknown> => {
  const copy = structuredClone<Record<string, unknown>>(payload);
  let at: Record<string, unknown> = copy;
  for (const step of path.slice(0, -1)) at = at[step] as Record<string, unknown>;
  Reflect.deleteProperty(at, path.at(-1) ?? "");
  return copy;
};

describe("reading a block action", () => {
  it("reads the button, the pause it carries, the actor, the message and a key of this click", () => {
    expect(inboundOf(clickPayload())).toStrictEqual({
      kind: "action",
      key: "a:trigger-1:1767603600.0000",
      actionId: "agboss_approve",
      pauseId: "0123456789abcdef0123456789abcdef",
      actor: { id: "U_APPROVER", orgId: "T_ACME" },
      envelopeTeamId: "T_ACME",
      message: { channel: "C100", ts: "111.222" },
      answeredAt: ANSWERED_AT,
    });
  });

  it.each([
    ["user", ["user"]],
    ["user id", ["user", "id"]],
    ["user team, whatever the envelope says", ["user", "team_id"]],
    ["channel", ["channel"]],
    ["channel id", ["channel", "id"]],
    ["message", ["message"]],
    ["message ts", ["message", "ts"]],
  ])("refuses a click with no %s", (_name, path) => {
    const payload = without(clickPayload(), path);
    const kind = inboundOf(payload).kind;
    expect(kind).toBe("invalid");
  });

  it.each([
    ["actions", ["actions"]],
    ["the first action's id", ["actions", "0", "action_id"]],
    ["the first action's value", ["actions", "0", "value"]],
  ])("ignores a click with no %s, never invents one", (_name, path) => {
    expect(inboundOf(without(clickPayload(), path)).kind).toBe("ignore");
  });

  it("ignores an empty actions list and an action that is not an object", () => {
    expect(inboundOf({ ...clickPayload(), actions: [] }).kind).toBe("ignore");
    expect(inboundOf({ ...clickPayload(), actions: ["x"] }).kind).toBe("ignore");
    expect(inboundOf({ ...clickPayload(), actions: "x" }).kind).toBe("ignore");
  });

  it("falls back to a digest of the payload when the click has no trigger or timestamp", () => {
    const bare = without(without(clickPayload(), ["trigger_id"]), ["actions", "0", "action_ts"]);
    const other = { ...bare, user: { id: "U_OTHER", team_id: "T_ACME" } };
    const a = inboundOf(bare);
    const b = inboundOf(other);
    if (a.kind !== "action" || b.kind !== "action") throw new Error("not actions");
    expect(a.key).toMatch(/^a::[0-9a-f]{64}$/);
    expect(a.key).not.toBe(b.key);
  });

  it("keys two clicks apart by trigger id and by action timestamp", () => {
    const first = inboundOf(clickPayload({ triggerId: "x" }));
    const second = inboundOf(clickPayload({ triggerId: "y" }));
    if (first.kind !== "action" || second.kind !== "action") throw new Error("not actions");
    expect(first.key).not.toBe(second.key);
  });

  it("the user's own team counts, never the envelope's", () => {
    const both = inboundOf({ ...clickPayload(), user: { id: "U1", team_id: "T_USER" } });
    expect(both).toMatchObject({ actor: { id: "U1", orgId: "T_USER" }, envelopeTeamId: "T_ACME" });
    const userOnly = inboundOf({
      ...clickPayload(),
      team: undefined,
      user: { id: "U1", team_id: "T_USER" },
    });
    expect(userOnly).toMatchObject({ actor: { orgId: "T_USER" } });
    expect(userOnly).not.toHaveProperty("envelopeTeamId");
  });

  it("ignores other payload types, even one that carries a message event", () => {
    const message = (replyEvent("x", { user_team: "T1" }) as { event: unknown }).event;
    expect(
      inboundOf({
        type: "view_submission",
        event: message,
        team_id: "T1",
        is_ext_shared_channel: false,
      }).kind,
    ).toBe("ignore");
    expect(inboundOf({ type: "view_submission" }).kind).toBe("ignore");
    expect(inboundOf({}).kind).toBe("ignore");
  });
});

describe("reading a threaded reply", () => {
  it("reads the thread's parent message, the text and the actor", () => {
    expect(inboundOf(replyEvent("fine"))).toStrictEqual({
      kind: "reply",
      key: "e:Ev1",
      thread: { channel: "C100", ts: "111.222" },
      said: { text: "fine" },
      actor: { id: "U_REPLIER", orgId: "T_ACME" },
      envelopeTeamId: "T_ACME",
      answeredAt: ANSWERED_AT,
    });
  });

  it.each([
    ["thread_ts", ["event", "thread_ts"]],
    ["channel", ["event", "channel"]],
    ["text", ["event", "text"]],
    ["user", ["event", "user"]],
    ["event", ["event"]],
    ["team", ["team_id"]],
  ])("ignores a reply with no %s", (_name, path) => {
    expect(inboundOf(without(replyEvent("fine"), path)).kind).toBe("ignore");
  });

  it("reads a reply also sent to the channel: `thread_broadcast` is a person's answer too", () => {
    expect(inboundOf(replyEvent("fine", { subtype: "thread_broadcast" }))).toStrictEqual(
      inboundOf(replyEvent("fine")),
    );
  });

  it("ignores events that are not a person's plain message", () => {
    for (const extra of [
      { type: "reaction_added" },
      { subtype: "bot_message" },
      { bot_id: "B1" },
      { subtype: "thread_broadcast", bot_id: "B1" },
      { ts: "111.222" },
    ])
      expect(inboundOf(replyEvent("x", extra)).kind).toBe("ignore");
  });

  it("a person Slack names no team of is of the workspace only where nobody from outside can be", () => {
    const inside = replyEvent("x");
    expect(inboundOf(inside)).toMatchObject({ actor: { orgId: "T_ACME" } });
    for (const isShared of [true, undefined, "false"]) {
      const payload = { ...inside, is_ext_shared_channel: isShared };
      expect(inboundOf(payload).kind).toBe("ignore");
      const named = { ...replyEvent("x", { user_team: "T_U" }), is_ext_shared_channel: isShared };
      expect(inboundOf(named)).toMatchObject({ actor: { orgId: "T_U" }, envelopeTeamId: "T_ACME" });
    }
  });

  it("takes the team from the event's user_team, then its team, then the envelope", () => {
    expect(inboundOf(replyEvent("x", { user_team: "T_U", team: "T_E" }))).toMatchObject({
      actor: { orgId: "T_U" },
    });
    expect(inboundOf(replyEvent("x", { team: "T_E" }))).toMatchObject({ actor: { orgId: "T_E" } });
    const noEnvelope = { ...replyEvent("x", { user_team: "T_U" }), team_id: undefined };
    const read = inboundOf(noEnvelope);
    expect(read).toMatchObject({ actor: { orgId: "T_U" } });
    expect(read).not.toHaveProperty("envelopeTeamId");
  });

  it("keys by event id, else by a digest of the payload", () => {
    const bare = { ...replyEvent("x"), event_id: undefined };
    const read = inboundOf(bare);
    if (read.kind !== "reply") throw new Error("not a reply");
    expect(read.key).toMatch(/^e:[0-9a-f]{64}$/);
  });
});

describe("errorName", () => {
  it("names an error's class and nothing of a thrown value that is not one", () => {
    expect(errorName(new TypeError("secret text"))).toBe("TypeError");
    expect(errorName("secret text")).toBe("unknown");
  });
});
