import {
  reportChannelInbound,
  type ChannelInboundOutcome,
  type ChannelInboundTransport,
  type W3CTraceContext,
} from "@agboss/core";
import type { SlackClock } from "../support/clock.js";
import { DispatchOutcome } from "./dispatch-outcome.js";

/** How one delivery reached the package: by what transport, when, and in whose trace. */
export interface InboundOrigin {
  readonly transport: Extract<ChannelInboundTransport, "webhook" | "socket">;
  /** When it arrived, on the listener's clock. */
  readonly receivedAt: Date;
  /** The trace the request came with (#1611); a Socket Mode envelope has no headers, so none. */
  readonly traceContext?: W3CTraceContext | undefined;
  /** Slack said that it does not deliver this payload again: an answer that fails now is let go, and the person is told. */
  readonly isLast?: boolean;
}

/** What became of a payload, in the core's words for the inbound metric (#1612). */
const INBOUND: Readonly<Record<DispatchOutcome, ChannelInboundOutcome>> = {
  [DispatchOutcome.Resumed]: "accepted",
  [DispatchOutcome.Duplicate]: "duplicate",
  [DispatchOutcome.Closed]: "ignored",
  [DispatchOutcome.Ignored]: "ignored",
  [DispatchOutcome.NotTaken]: "ignored",
  [DispatchOutcome.Unknown]: "ignored",
  [DispatchOutcome.Forbidden]: "unauthorized",
  [DispatchOutcome.Failed]: "failed",
  [DispatchOutcome.Unconfirmed]: "failed",
};

/**
 * Tells the application's meter of one delivery (#1612): the channel's name, the transport, the outcome and the
 * seconds since it arrived — never a payload, an id or a person. `SlackClock` has no monotonic reading, so the
 * duration is a difference of `now()`, never below zero when the clock is set back. Never throws.
 */
export function reportInbound(
  app: object,
  clock: Pick<SlackClock, "now">,
  channel: string,
  { transport, receivedAt }: InboundOrigin,
  outcome: DispatchOutcome,
): void {
  reportChannelInbound(app, {
    channel,
    transport,
    outcome: INBOUND[outcome],
    durationSeconds: Math.max(0, clock.now().getTime() - receivedAt.getTime()) / 1000,
  });
}
