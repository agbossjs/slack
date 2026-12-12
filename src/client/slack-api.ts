import { AllowAmbientEffects } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import type { SlackClock } from "../support/clock.js";
import { SlackApiError } from "../support/errors.js";
import { asObject, textOf, type JsonObject } from "../support/json.js";
import { resolveSecret, type SecretSource } from "../support/secret.js";
import type { SlackBlock } from "../blocks/slack-block.js";

export interface SlackApiOptions {
  /** `xoxb-…`, for `chat.postMessage` and `chat.update`. */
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
}

/** A message to post or to replace. `text` is the notification text and the fallback of the blocks. */
export interface SlackMessage {
  readonly channel: string;
  readonly text: string;
  readonly blocks: readonly SlackBlock[];
  readonly threadTs?: string;
}

/** Where a posted message is. */
export interface SlackMessageRef {
  readonly channel: string;
  readonly ts: string;
}

const MAX_RETRY_AFTER_SECONDS = 60;

/**
 * The few Slack Web API methods this package needs, over the platform's `fetch` — no Slack SDK. It
 * never puts a token or a body in an error: `SlackApiError` carries Slack's own error code only.
 */
@AllowAmbientEffects({
  reason: "calls the Slack Web API with the platform fetch; no Slack SDK is pulled in",
})
export class SlackApiClient {
  readonly #options: SlackApiOptions;

  constructor(options: SlackApiOptions) {
    this.#options = options;
  }

  /** `chat.postMessage`: where the message landed. */
  async postMessage(message: SlackMessage): Promise<SlackMessageRef> {
    const body = await this.#call("chat.postMessage", this.#options.botToken, {
      channel: message.channel,
      text: message.text,
      blocks: message.blocks,
      ...(message.threadTs === undefined ? {} : { thread_ts: message.threadTs }),
    });
    const channel = textOf(body.channel);
    const ts = textOf(body.ts);
    if (channel === undefined || ts === undefined)
      throw new SlackApiError("chat.postMessage", "invalid_response");
    return { channel, ts };
  }

  /** `chat.update`: replaces the message's text and blocks. */
  async updateMessage(ref: SlackMessageRef, message: Omit<SlackMessage, "channel">): Promise<void> {
    await this.#call("chat.update", this.#options.botToken, {
      channel: ref.channel,
      ts: ref.ts,
      text: message.text,
      blocks: message.blocks,
    });
  }

  /** `apps.connections.open`: a fresh, single-use Socket Mode `wss://` URL. */
  async openSocketUrl(): Promise<string> {
    const appToken = this.#options.appToken;
    if (appToken === undefined) throw new SlackApiError("apps.connections.open", "no_app_token");
    const body = await this.#call("apps.connections.open", appToken, {});
    const url = textOf(body.url);
    if (!url?.startsWith("wss://"))
      throw new SlackApiError("apps.connections.open", "invalid_response");
    return url;
  }

  async #call(method: string, token: SecretSource, payload: JsonObject): Promise<JsonObject> {
    const send = this.#options.fetch ?? fetch;
    const base = this.#options.baseUrl ?? "https://slack.com/api";
    const limit = this.#options.maxRateLimitRetries ?? 3;
    for (let attempt = 0; ; attempt += 1) {
      const response = await send(`${base}/${method}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await resolveSecret(token, `the token of ${method}`)}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(payload),
      });
      if (response.status === 429 && attempt < limit) {
        await this.#options.clock.sleep(retryAfterOf(response));
        continue;
      }
      return answerOf(method, response);
    }
  }
}

/** `Retry-After` as a wait, bounded; one second when it is missing or unreadable. */
function retryAfterOf(response: Response): ReturnType<typeof seconds> {
  const given = Number(response.headers.get("retry-after"));
  const valid = Number.isFinite(given) && given > 0;
  return seconds(valid ? Math.min(given, MAX_RETRY_AFTER_SECONDS) : 1);
}

async function answerOf(method: string, response: Response): Promise<JsonObject> {
  if (!response.ok) throw new SlackApiError(method, `http_${String(response.status)}`);
  const body = asObject(await response.json().catch(() => undefined));
  if (body === undefined) throw new SlackApiError(method, "invalid_response");
  if (body.ok !== true) throw new SlackApiError(method, textOf(body.error) ?? "unknown_error");
  return body;
}
