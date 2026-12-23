import type { SlackApiClient } from "../client/slack-api.js";
import type { SlackInboundOptions } from "../dispatch/dispatcher-options.js";
import { SlackDispatcher } from "../dispatch/slack-dispatcher.js";
import type { SlackClock } from "../support/clock.js";
import type { SlackPauseApp } from "../support/pause-app.js";
import { servicesOf } from "../support/services.js";
import { platformWebSocket, type WebSocketFactory } from "./slack-websocket.js";
import { SocketSupervisor } from "./socket-supervisor.js";

export interface SlackSocketModeOptions extends SlackInboundOptions {
  /** A client built with the `xapp-…` `appToken` (`connections:write`); it also tells people why an answer was not taken. */
  readonly api: SlackApiClient;
  /** Reconnect backoff and the hello timeout are on it; default the application's own (`app.resolve(Clock)`). */
  readonly clock?: SlackClock;
  /** A WebSocket of your own (a test's fake); default Node's global one. */
  readonly sockets?: WebSocketFactory;
}

export interface SlackSocketModeHandle {
  /** Closes every socket, waits for the answers in flight, and leaves no timer behind. */
  stop(): Promise<void>;
}

/**
 * NAT-free Slack: opens the connection from this process to Slack (no inbound port, no public URL),
 * records button clicks and threaded replies through `app.enqueueResume`, acknowledges each envelope once that is done
 * (one that could not be recorded is not acknowledged), reconnects when the socket drops and rolls over when Slack asks for a refresh. Several
 * listeners on one application (pods) are safe: the core records one answer per pause, the others see it closed.
 * Throws when the application has no `enqueueResume`.
 */
export function startSlackSocketMode(
  app: SlackPauseApp,
  options: SlackSocketModeOptions,
): SlackSocketModeHandle {
  const services = servicesOf(app, options);
  const supervisor = new SocketSupervisor({
    api: options.api,
    dispatcher: new SlackDispatcher(app, options, services),
    clock: services.clock,
    sockets: options.sockets ?? platformWebSocket,
    logger: services.logger,
  });
  supervisor.start();
  return { stop: () => supervisor.stop() };
}
