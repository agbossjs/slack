import type { seconds } from "@agboss/core/units";
import type { SlackBlock } from "../blocks/slack-block.js";
import type { SlackClock } from "../support/clock.js";
import { SlackApiError } from "../support/errors.js";
import { asObject, textOf } from "../support/json.js";
import type { SecretSource } from "../support/secret.js";
import { SlackCaller } from "./slack-caller.js";

export interface SlackApiOptions {
  /** `xoxb-…`, for `chat.postMessage`, `chat.update` and `chat.postEphemeral`. */
  readonly botToken: SecretSource;
  /** `xapp-…` with `connections:write`, for Socket Mode only. */
  readonly appToken?: SecretSource;
  /** The runtime clock: `Retry-After` waits are on it. */
  readonly clock: SlackClock;
  /** A `fetch` of your own (a proxy, a test); default the global one. */
  readonly fetch?: typeof fetch;
  /** Default `https://slack.com/api`. */
  readonly baseUrl?: string;
  /** How many times a 429 is waited out and retried; default 3. */
  readonly maxRateLimitRetries?: number;
  /** How long one request may take, its answer's body included, before it is given up as `timeout`; default 30 s. */
  readonly timeout?: ReturnType<typeof seconds>;
}

/** A message to post or to replace. `text` is the notification text and the fallback of the blocks. */
export interface SlackMessage {
  readonly channel: string;
  readonly text: string;
  readonly blocks: readonly SlackBlock[];
  readonly threadTs?: string;
}

/** A message only `user` sees, in `channel` or in one of its threads. */
export interface SlackEphemeral {
  readonly channel: string;
  readonly user: string;
  readonly text: string;
  readonly threadTs?: string;
}

/** Where a posted message is. */
export interface SlackMessageRef {
  readonly channel: string;
  readonly ts: string;
}

/** The largest page of members Slack gives. */
const PAGE = "1000";

/**
 * The few Slack Web API methods this package needs, over the platform's `fetch` — no Slack SDK. It
 * never puts a token or a body in an error: `SlackApiError` carries Slack's own error code only.
 */
export class SlackApiClient {
  readonly #options: SlackApiOptions;
  readonly #caller: SlackCaller;

  constructor(options: SlackApiOptions) {
    this.#options = options;
    this.#caller = new SlackCaller(options);
  }

  /** `chat.postMessage`: where the message landed. */
  async postMessage(message: SlackMessage): Promise<SlackMessageRef> {
    const body = await this.#caller.write("chat.postMessage", this.#options.botToken, {
      channel: message.channel,
      text: message.text,
      blocks: message.blocks,
      thread_ts: message.threadTs, // left out of the JSON when undefined
    });
    const channel = textOf(body.channel);
    const ts = textOf(body.ts);
    if (channel === undefined || ts === undefined)
      throw new SlackApiError("chat.postMessage", "invalid_response");
    return { channel, ts };
  }

  /** `chat.update`: replaces the message's text and blocks. */
  async updateMessage(ref: SlackMessageRef, message: Omit<SlackMessage, "channel">): Promise<void> {
    await this.#caller.write("chat.update", this.#options.botToken, {
      channel: ref.channel,
      ts: ref.ts,
      text: message.text,
      blocks: message.blocks,
    });
  }

  /** `chat.postEphemeral`: says something to one person. */
  async postEphemeral(message: SlackEphemeral): Promise<void> {
    await this.#caller.write("chat.postEphemeral", this.#options.botToken, {
      channel: message.channel,
      user: message.user,
      text: message.text,
      thread_ts: message.threadTs, // left out of the JSON when undefined
    });
  }

  /** `apps.connections.open`: a fresh, single-use Socket Mode `wss://` URL. */
  async openSocketUrl(): Promise<string> {
    const appToken = this.#options.appToken;
    if (appToken === undefined) throw new SlackApiError("apps.connections.open", "no_app_token");
    const body = await this.#caller.write("apps.connections.open", appToken, {});
    const url = textOf(body.url);
    if (!url?.startsWith("wss://"))
      throw new SlackApiError("apps.connections.open", "invalid_response");
    return url;
  }

  /** `conversations.members`: whether `user` is in the channel now (scope `channels:read`, or `groups:read` of a private one). */
  async isInConversation(channel: string, user: string, signal: AbortSignal): Promise<boolean> {
    const method = "conversations.members";
    const query: Record<string, string> = { channel, limit: PAGE };
    for (;;) {
      const body = await this.#caller.read(method, this.#options.botToken, query, signal);
      if (listOf(method, body.members).includes(user)) return true;
      const next = textOf(asObject(body.response_metadata)?.next_cursor);
      if (next === undefined) return false;
      query.cursor = next;
    }
  }

  /** `usergroups.users.list`: whether `user` is in the user group now (scope `usergroups:read`). */
  async isInUserGroup(usergroup: string, user: string, signal: AbortSignal): Promise<boolean> {
    const method = "usergroups.users.list";
    const body = await this.#caller.read(method, this.#options.botToken, { usergroup }, signal);
    return listOf(method, body.users).includes(user);
  }
}

/** The list Slack answered with; an answer without one says nothing of anybody. */
function listOf(method: string, value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new SlackApiError(method, "invalid_response");
  return value;
}
