import { AllowAmbientEffects } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import type { SlackClock } from "../support/clock.js";
import { SlackApiError } from "../support/errors.js";
import { asObject, textOf, type JsonObject } from "../support/json.js";
import { resolveSecret, type SecretSource } from "../support/secret.js";
import { withinLimit } from "../support/time-limit.js";

/** How the calls are made: the transport, the time and the limits. */
export interface SlackCallerOptions {
  readonly clock: SlackClock;
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
  readonly maxRateLimitRetries?: number;
  readonly timeout?: ReturnType<typeof seconds>;
}

const MAX_RETRY_AFTER_SECONDS = 60;
const DEFAULT_TIMEOUT = seconds(30);

/** One HTTP answer, its body read (`undefined`: not JSON). */
interface Answer {
  readonly response: Response;
  readonly body: unknown;
}

/** One request of the Web API: its method's name, the token's header and what is sent. */
interface Outgoing {
  readonly method: string;
  readonly authorization: string;
  readonly body: string | URLSearchParams;
}

/** One HTTP call of a Slack Web API method, its limits and its errors: Slack's own code only, never a token or a body. */
@AllowAmbientEffects({
  reason: "calls the Slack Web API with the platform fetch; no Slack SDK is pulled in",
})
export class SlackCaller {
  readonly #options: SlackCallerOptions;

  constructor(options: SlackCallerOptions) {
    this.#options = options;
  }

  /** A write: its arguments as JSON; a 429 is waited out and sent again. */
  async write(method: string, token: SecretSource, payload: JsonObject): Promise<JsonObject> {
    const limit = this.#options.maxRateLimitRetries ?? 3;
    for (let attempt = 0; ; attempt += 1) {
      const answer = await this.#request(method, token, JSON.stringify(payload));
      if (answer.response.status === 429 && attempt < limit) {
        await this.#options.clock.sleep(retryAfterOf(answer.response));
        continue;
      }
      return resultOf(method, answer);
    }
  }

  /** A read somebody waits for: its arguments as a form (Slack reads no JSON there), sent once, given up with `signal`. */
  async read(
    method: string,
    token: SecretSource,
    query: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    return resultOf(method, await this.#request(method, token, new URLSearchParams(query), signal));
  }

  async #request(
    method: string,
    token: SecretSource,
    body: Outgoing["body"],
    until?: AbortSignal,
  ): Promise<Answer> {
    const authorization = `Bearer ${await resolveSecret(token, `the token of ${method}`)}`;
    return withinLimit(
      this.#options.clock,
      this.#options.timeout ?? DEFAULT_TIMEOUT,
      (signal) =>
        this.#send(
          { method, authorization, body },
          until === undefined ? signal : AbortSignal.any([signal, until]),
        ),
      () => new SlackApiError(method, "timeout"),
    );
  }

  async #send({ method, authorization, body }: Outgoing, signal: AbortSignal): Promise<Answer> {
    const send = this.#options.fetch ?? fetch;
    const base = this.#options.baseUrl ?? "https://slack.com/api";
    const type =
      typeof body === "string" ? "application/json" : "application/x-www-form-urlencoded";
    const response = await send(`${base}/${method}`, {
      method: "POST",
      headers: { authorization, "content-type": `${type}; charset=utf-8` },
      body,
      signal,
    });
    return { response, body: await response.json().catch(() => undefined) };
  }
}

/** `Retry-After` as a wait, bounded; one second when it is missing or unreadable. */
function retryAfterOf(response: Response): ReturnType<typeof seconds> {
  const given = Number(response.headers.get("retry-after"));
  const valid = Number.isFinite(given) && given > 0;
  return seconds(valid ? Math.min(given, MAX_RETRY_AFTER_SECONDS) : 1);
}

function resultOf(method: string, { response, body: read }: Answer): JsonObject {
  if (!response.ok) throw new SlackApiError(method, `http_${String(response.status)}`);
  const body = asObject(read);
  if (body === undefined) throw new SlackApiError(method, "invalid_response");
  if (body.ok !== true) throw new SlackApiError(method, textOf(body.error) ?? "unknown_error");
  return body;
}
