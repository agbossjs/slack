import { seconds } from "@agboss/core/units";
import type { SlackClock } from "../support/clock.js";
import { DispatchOutcome } from "../dispatch/dispatch-outcome.js";
import type { SlackInboundOptions } from "../dispatch/dispatcher-options.js";
import { SlackDispatcher } from "../dispatch/slack-dispatcher.js";
import { errorName } from "../support/logger.js";
import type { SlackPauseApp } from "../support/pause-app.js";
import { resolveSecret, type SecretSource } from "../support/secret.js";
import { servicesOf } from "../support/services.js";
import { SignatureVerdict, verifySlackSignature } from "../signing/slack-signature.js";
import {
  headerOf,
  payloadOf,
  type SlackWebhookRequest,
  type SlackWebhookResponse,
} from "./webhook-request.js";

export type { SlackWebhookRequest, SlackWebhookResponse } from "./webhook-request.js";

export interface SlackWebhookOptions extends SlackInboundOptions {
  /** The Slack app's signing secret (`Basic Information`): never logged. */
  readonly signingSecret: SecretSource;
  /** The replay window is read on it; default the application's own (`app.resolve(Clock)`): pin it to the runtime clock in an eval. */
  readonly clock?: SlackClock;
  /** The largest body accepted, in bytes, checked before anything is read of it; default 1 MiB (413). The route should cap the read too. */
  readonly maxBodyBytes?: number;
  /** How long a request waits for `app.resume` before it is acknowledged anyway; default 2.5 s (Slack gives 3 s). */
  readonly ackWithin?: ReturnType<typeof seconds>;
}

export interface SlackWebhookListener {
  /** Mount on the route Slack posts to (interactivity and event subscriptions): the raw body, as it came. */
  handler(request: SlackWebhookRequest): Promise<SlackWebhookResponse>;
  /** Resolves when every answer started so far has settled: await it before `app.close()`. */
  settled(): Promise<void>;
}

const STATUS: Readonly<Record<DispatchOutcome, number>> = {
  [DispatchOutcome.Resumed]: 200,
  [DispatchOutcome.Duplicate]: 200,
  [DispatchOutcome.Ignored]: 200,
  [DispatchOutcome.Unknown]: 404,
  [DispatchOutcome.Forbidden]: 403,
  [DispatchOutcome.Failed]: 500,
};

const DEFAULT_ACK = seconds(2.5);
/** Slack's interactivity and event bodies are a few KB; a megabyte is far above any real one. */
const DEFAULT_MAX_BODY_BYTES = 1_048_576;

/**
 * Signed HTTPS webhooks: Slack's v0 signature over the raw body is checked first (constant time,
 * fail closed), then the timestamp against the runtime clock, and only then is the body parsed. An
 * answer that takes longer than Slack's 3 seconds is acknowledged with 200 and finishes in the
 * listener's own in-flight set; Slack's retry of it is recognised and not applied twice.
 */
export function slackWebhookListener(
  app: SlackPauseApp,
  options: SlackWebhookOptions,
): SlackWebhookListener {
  const { clock, logger } = servicesOf(app, options);
  const dispatcher = new SlackDispatcher(app, options, logger);
  const maxBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const answer = async (request: SlackWebhookRequest): Promise<SlackWebhookResponse> => {
    if (Buffer.byteLength(request.body) > maxBytes) return { status: 413 };
    const verdict = verifySlackSignature({
      // Stryker disable next-line StringLiteral: the setting's name only words an error the handler turns into a bare 500
      signingSecret: await resolveSecret(options.signingSecret, "the signing secret"),
      timestamp: headerOf(request, "x-slack-request-timestamp"),
      signature: headerOf(request, "x-slack-signature"),
      rawBody: request.body,
      now: clock.now(),
    });
    if (verdict !== SignatureVerdict.Valid) {
      logger.warn("slack.webhook-rejected", { verdict });
      return { status: 401 };
    }
    const read = payloadOf(request);
    if (read.kind === "challenge")
      return { status: 200, body: read.challenge, contentType: "text/plain" };
    if (read.kind === "unreadable") return { status: 400 };
    const outcome = await within(dispatcher.dispatch(read.inbound), clock, options);
    return { status: STATUS[outcome] };
  };
  // never a rejection for the route to leave unhandled: what cannot be answered is a bare 500
  const handler = (request: SlackWebhookRequest): Promise<SlackWebhookResponse> =>
    answer(request).catch((error: unknown) => {
      logger.warn("slack.webhook-failed", {
        error: errorName(error),
      });
      return { status: 500 };
    });
  return { handler, settled: () => dispatcher.settled() };
}

/** The outcome of `work`, or `Resumed` once the ack budget has passed: the answer goes on in the background. */
async function within(
  work: Promise<DispatchOutcome>,
  clock: SlackClock,
  options: SlackWebhookOptions,
): Promise<DispatchOutcome> {
  const stop = new AbortController();
  const budget = clock
    .sleep(options.ackWithin ?? DEFAULT_ACK, stop.signal)
    .then(() => DispatchOutcome.Resumed);
  try {
    return await Promise.race([work, budget]);
  } finally {
    stop.abort();
  }
}
