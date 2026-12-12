import { seconds } from "@agboss/core/units";
import type { SlackClock } from "../support/clock.js";
import { DispatchOutcome } from "../dispatch/dispatch-outcome.js";
import type { SlackInboundOptions } from "../dispatch/dispatcher-options.js";
import { SlackDispatcher } from "../dispatch/slack-dispatcher.js";
import { SILENT_LOGGER } from "../support/logger.js";
import type { SlackPauseApp } from "../support/pause-app.js";
import { resolveSecret, type SecretSource } from "../support/secret.js";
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
  /** The application's runtime clock: the replay window is read on it. */
  readonly clock: SlackClock;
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
  const dispatcher = new SlackDispatcher(app, options);
  const logger = options.logger ?? SILENT_LOGGER;
  const handler = async (request: SlackWebhookRequest): Promise<SlackWebhookResponse> => {
    const verdict = verifySlackSignature({
      signingSecret: await resolveSecret(options.signingSecret, "the signing secret"),
      timestamp: headerOf(request, "x-slack-request-timestamp"),
      signature: headerOf(request, "x-slack-signature"),
      rawBody: request.body,
      now: options.clock.now(),
    });
    if (verdict !== SignatureVerdict.Valid) {
      logger.warn("slack.webhook-rejected", { verdict });
      return { status: 401 };
    }
    const read = payloadOf(request);
    if (read.kind === "challenge")
      return { status: 200, body: read.challenge, contentType: "text/plain" };
    if (read.kind === "unreadable") return { status: 400 };
    const outcome = await within(dispatcher.dispatch(read.inbound), options);
    return { status: STATUS[outcome] };
  };
  return { handler, settled: () => dispatcher.settled() };
}

/** The outcome of `work`, or `Resumed` once the ack budget has passed: the answer goes on in the background. */
async function within(
  work: Promise<DispatchOutcome>,
  options: SlackWebhookOptions,
): Promise<DispatchOutcome> {
  const stop = new AbortController();
  const budget = options.clock
    .sleep(options.ackWithin ?? DEFAULT_ACK, stop.signal)
    .then(() => DispatchOutcome.Resumed);
  try {
    return await Promise.race([work, budget]);
  } finally {
    stop.abort();
  }
}
