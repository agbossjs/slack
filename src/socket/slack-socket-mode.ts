import type { SlackApiClient } from "../client/slack-api.js";
import type { SlackInboundOptions } from "../dispatch/dispatcher-options.js";
import { SlackDispatcher } from "../dispatch/slack-dispatcher.js";
import type { SlackClock } from "../support/clock.js";
import { SILENT_LOGGER } from "../support/logger.js";
import type { SlackPauseApp } from "../support/pause-app.js";
import { platformWebSocket, type WebSocketFactory } from "./slack-websocket.js";
import { SocketSupervisor } from "./socket-supervisor.js";

export interface SlackSocketModeOptions extends SlackInboundOptions {
  /** A client built with the `xapp-…` `appToken` (`connections:write`). */
  readonly api: SlackApiClient;
  /** The application's runtime clock: reconnect backoff and the hello timeout are on it. */
  readonly clock: SlackClock;
  /** A WebSocket of your own (a test's fake); default Node's global one. */
  readonly sockets?: WebSocketFactory;
}

export interface SlackSocketModeHandle {
  /** Closes every socket, waits for the answers in flight, and leaves no timer behind. */
  stop(): Promise<void>;
}

/**
 * NAT-free Slack: opens the connection from this process to Slack (no inbound port, no public URL),
 * acknowledges each envelope the moment it arrives, answers button clicks and threaded replies through
 * `app.resume`, reconnects when the socket drops and rolls over when Slack asks for a refresh. Several
 * listeners on one application (pods) are safe: the core records one answer per pause, the others see it closed.
 */
export function startSlackSocketMode(
  app: SlackPauseApp,
  options: SlackSocketModeOptions,
): SlackSocketModeHandle {
  const supervisor = new SocketSupervisor({
    api: options.api,
    dispatcher: new SlackDispatcher(app, options),
    clock: options.clock,
    sockets: options.sockets ?? platformWebSocket,
    logger: options.logger ?? SILENT_LOGGER,
  });
  supervisor.start();
  return { stop: () => supervisor.stop() };
}
