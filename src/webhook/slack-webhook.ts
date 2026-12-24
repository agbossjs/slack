import { bytes, seconds, type Bytes } from "@agboss/core/units";
import type { SlackClock } from "../support/clock.js";
import { DispatchOutcome } from "../dispatch/dispatch-outcome.js";
import type { SlackInboundOptions } from "../dispatch/dispatcher-options.js";
import type { InboundOrigin } from "../dispatch/inbound-origin.js";
import { SlackDispatcher } from "../dispatch/slack-dispatcher.js";
import { errorName } from "../support/logger.js";
import type { SlackPauseApp } from "../support/pause-app.js";
import { resolveSecret, type SecretSource } from "../support/secret.js";
import { servicesOf } from "../support/services.js";
import { SignatureVerdict, verifySlackSignature } from "../signing/slack-signature.js";
import {
  headerOf,
  payloadOf,
  traceContextOf,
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
  /**
   * How long a request waits for its answer to be recorded before it is told 503; default 2.5 s (Slack gives 3 s). The
   * recording goes on, and Slack's retry joins it.
   */
  readonly ackWithin?: ReturnType<typeof seconds>;
}

/** The shape `@agboss/core/http` mounts (agbossjs/agboss#1617): the adapter reads the body and hands over what came. */
export interface SlackWebhookListener {
  readonly kind: "raw-body";
  /** Mount on the route Slack posts to (interactivity and event subscriptions): the raw body, as it came. */
  readonly handle: (request: SlackWebhookRequest) => Promise<SlackWebhookResponse>;
  /** What the options say: the adapter reads no more of a body (its own default is 1 MiB too). */
  readonly maxBodyBytes: Bytes;
  /** Resolves when every answer started so far has settled, one still running after its request was answered too, and its person was told: await it before `app.close()`. */
  readonly settled: () => Promise<void>;
}

/** A 5xx asks Slack for the payload again: only for what that may mend. A refusal is told to the person instead. */
const statusOf = (outcome: DispatchOutcome): number =>
  outcome === DispatchOutcome.Failed ? 500 : 200;

const DEFAULT_ACK = seconds(2.5);
/** Slack repeats an event three times: almost at once, after a minute and after five. */
const LAST_RETRY = "3";
/** Slack's interactivity and event bodies are a few KB; a megabyte is far above any real one. */
const DEFAULT_MAX_BODY_BYTES = 1_048_576;

/**
 * Signed HTTPS webhooks: Slack's v0 signature over the raw body is checked first (constant time,
 * fail closed), then the timestamp against the runtime clock, and only then is the body parsed. A 200
 * means that the answer is recorded, never can be, or could not be confirmed within `ANSWER_RETRY_FOR`. One that is not recorded within Slack's 3 seconds is told 503 and
 * finishes in the listener's own in-flight set; Slack's retry of it is recognised and not applied twice. Every request
 * is told to the inbound metric once: what is refused before it is dispatched here, the rest by the
 * dispatcher when its answer has settled.
 */
export function slackWebhookListener(
  app: SlackPauseApp,
  options: SlackWebhookOptions,
): SlackWebhookListener {
  const services = servicesOf(app, options);
  const { clock, logger } = services;
  const dispatcher = new SlackDispatcher(app, options, services);
  const maxBodyBytes = bytes(options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  const answer = async (
    request: SlackWebhookRequest,
    origin: InboundOrigin,
  ): Promise<SlackWebhookResponse> => {
    if (Buffer.byteLength(request.body) > maxBodyBytes) {
      dispatcher.report(DispatchOutcome.Ignored, origin);
      return { status: 413 };
    }
    const verdict = await verdictOf(request, options.signingSecret, clock);
    if (verdict !== SignatureVerdict.Valid) {
      logger.warn("slack.webhook-rejected", { verdict });
      dispatcher.report(DispatchOutcome.Forbidden, origin);
      return { status: 401 };
    }
    const read = payloadOf(request);
    if (read.kind !== "inbound") {
      dispatcher.report(DispatchOutcome.Ignored, origin);
      return read.kind === "unreadable"
        ? { status: 400 }
        : { status: 200, body: read.challenge, contentType: "text/plain" };
    }
    const work = dispatcher.dispatch(read.inbound, {
      ...origin,
      traceContext: traceContextOf(request),
      isLast: headerOf(request, "x-slack-retry-num") === LAST_RETRY,
    });
    const outcome = await within(work, clock, options);
    return { status: outcome === undefined ? 503 : statusOf(outcome) };
  };
  // never a rejection for the route to leave unhandled: what cannot be answered is a bare 500
  const handle = (request: SlackWebhookRequest): Promise<SlackWebhookResponse> => {
    const origin: InboundOrigin = { transport: "webhook", receivedAt: clock.now() };
    return answer(request, origin).catch((error: unknown) => {
      logger.warn("slack.webhook-failed", {
        error: errorName(error),
      });
      dispatcher.report(DispatchOutcome.Failed, origin);
      return { status: 500 };
    });
  };
  return { kind: "raw-body", handle, maxBodyBytes, settled: () => dispatcher.settled() };
}

/** Whether the request is Slack's own and fresh: the signature over its raw body, the timestamp on `clock`. */
async function verdictOf(
  request: SlackWebhookRequest,
  secret: SecretSource,
  clock: SlackClock,
): Promise<SignatureVerdict> {
  return verifySlackSignature({
    // Stryker disable next-line StringLiteral: the setting's name only words an error the handler turns into a bare 500
    signingSecret: await resolveSecret(secret, "the signing secret"),
    timestamp: headerOf(request, "x-slack-request-timestamp"),
    signature: headerOf(request, "x-slack-signature"),
    rawBody: request.body,
    now: clock.now(),
  });
}

/** The outcome of `work`; `undefined` once the budget has passed: it is not known, and the work goes on. */
async function within(
  work: Promise<DispatchOutcome>,
  clock: SlackClock,
  options: SlackWebhookOptions,
): Promise<DispatchOutcome | undefined> {
  const stop = new AbortController();
  const budget = clock.sleep(options.ackWithin ?? DEFAULT_ACK, stop.signal).then(() => undefined);
  try {
    return await Promise.race([work, budget]);
  } finally {
    stop.abort();
  }
}
