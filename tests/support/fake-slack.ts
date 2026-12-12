import { SlackApiClient } from "../../src/index.js";
import type { SlackClock } from "../../src/index.js";

export const BOT_TOKEN = "xoxb-secret-bot-token";
export const APP_TOKEN = "xapp-secret-app-token";

export interface SlackCall {
  readonly method: string;
  readonly body: Record<string, unknown>;
  readonly authorization: string;
}

interface Scripted {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

const scriptedResponse = (scripted: Scripted): Response =>
  new Response(JSON.stringify(scripted.body ?? { ok: false, error: "scripted" }), {
    status: scripted.status,
    headers: scripted.headers ?? {},
  });

/** A fake of Slack's Web API over `fetch`: it records every call and answers as scripted. */
export class FakeSlack {
  readonly calls: SlackCall[] = [];
  /** The `ts` the next `chat.postMessage` answers with. */
  nextTs = "111.222";
  /** Answers to give, in order, for a method before the normal one (`{ status, headers, body }`). */
  readonly scripted = new Map<
    string,
    { status: number; headers?: Record<string, string>; body?: unknown }[]
  >();
  /** A method's calls wait for this promise: a slow Slack. */
  readonly gates = new Map<string, Promise<void>>();
  socketUrl = "wss://wss-primary.slack.test/link/?ticket=one";

  readonly fetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = url.split("/api/")[1] ?? "";
    const headers = new Headers(init?.headers);
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
      string,
      unknown
    >;
    this.calls.push({ method, body, authorization: headers.get("authorization") ?? "" });
    const scripted = this.scripted.get(method)?.shift();
    const answer = (): Response =>
      scripted === undefined
        ? Response.json(this.#answer(method, body))
        : scriptedResponse(scripted);
    return (this.gates.get(method) ?? Promise.resolve()).then(answer);
  };

  api(clock: SlackClock): SlackApiClient {
    return new SlackApiClient({
      botToken: BOT_TOKEN,
      appToken: APP_TOKEN,
      clock,
      fetch: this.fetch,
    });
  }

  callsTo(method: string): SlackCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  #answer(method: string, body: Record<string, unknown>): Record<string, unknown> {
    if (method === "chat.postMessage") return { ok: true, channel: body.channel, ts: this.nextTs };
    if (method === "apps.connections.open") return { ok: true, url: this.socketUrl };
    return { ok: true };
  }
}

/** The action blocks of a message body (empty once a card is final). */
export function actionsOf(body: Record<string, unknown>): unknown[] {
  const blocks = body.blocks as { type: string }[];
  return blocks.filter((block) => block.type === "actions");
}
