import { seconds } from "@agboss/core/units";
import type { SlackApiClient } from "../client/slack-api.js";
import type { SlackDispatcher } from "../dispatch/slack-dispatcher.js";
import { inboundOf } from "../dispatch/slack-inbound.js";
import type { SlackClock } from "../support/clock.js";
import type { SlackLogger } from "../support/logger.js";
import { SocketConnection, type ConnectionHandlers, type Envelope } from "./socket-connection.js";
import type { WebSocketFactory } from "./slack-websocket.js";

export interface SupervisorDeps {
  readonly api: SlackApiClient;
  readonly dispatcher: SlackDispatcher;
  readonly clock: SlackClock;
  readonly sockets: WebSocketFactory;
  readonly logger: SlackLogger;
}

const HELLO_TIMEOUT = seconds(10);
const MAX_BACKOFF_SECONDS = 30;
const ANSWERED_TYPES = new Set(["events_api", "interactive"]);

/**
 * Keeps one Socket Mode connection alive, from this process outwards (no inbound port): opens it,
 * reconnects with backoff when it drops, opens the replacement before closing the old one when Slack
 * asks for a refresh, and on `stop()` closes every socket and waits for the answers in flight.
 */
export class SocketSupervisor implements ConnectionHandlers {
  readonly #deps: SupervisorDeps;
  readonly #stopping = new AbortController();
  readonly #sockets = new Set<SocketConnection>();
  readonly #tasks = new Set<Promise<unknown>>();
  #current: SocketConnection | undefined;
  #replacing = false;

  constructor(deps: SupervisorDeps) {
    this.#deps = deps;
  }

  start(): void {
    this.#spawn(this.#establish());
  }

  async stop(): Promise<void> {
    this.#stopping.abort();
    for (const socket of this.#sockets) socket.close();
    while (this.#tasks.size > 0) await Promise.allSettled([...this.#tasks]);
    await this.#deps.dispatcher.settled();
  }

  onEnvelope(connection: SocketConnection, envelope: Envelope): void {
    if (this.#stopping.signal.aborted) return;
    connection.ack(envelope.id);
    if (ANSWERED_TYPES.has(envelope.type) && envelope.payload !== undefined)
      void this.#deps.dispatcher.dispatch(inboundOf(envelope.payload));
  }

  onDisconnect(connection: SocketConnection, reason: string): void {
    if (reason !== "refresh_requested" || connection !== this.#current) return;
    this.#spawn(this.#replace(connection));
  }

  onClosed(connection: SocketConnection): void {
    this.#sockets.delete(connection);
    if (connection !== this.#current) return;
    this.#current = undefined;
    if (!this.#replacing && !this.#stopping.signal.aborted) this.#spawn(this.#establish());
  }

  #spawn(task: Promise<unknown>): void {
    this.#tasks.add(task);
    void task.finally(() => this.#tasks.delete(task));
  }

  /** Connects, retrying with a growing pause until it is up or the listener stops. */
  async #establish(): Promise<void> {
    for (let failures = 0; !this.#stopping.signal.aborted; failures += 1) {
      try {
        this.#current = await this.#connect();
        return;
      } catch {
        this.#deps.logger.warn("slack.socket-connect-failed", { attempt: failures + 1 });
        const pause = seconds(Math.min(2 ** failures, MAX_BACKOFF_SECONDS));
        await this.#deps.clock.sleep(pause, this.#stopping.signal);
      }
    }
  }

  /** Slack asked for a refresh: the new socket is live before the old one is let go. */
  async #replace(old: SocketConnection): Promise<void> {
    this.#replacing = true;
    try {
      const next = await this.#connect();
      this.#current = next;
      old.close();
    } catch {
      this.#deps.logger.warn("slack.socket-refresh-failed");
    } finally {
      this.#replacing = false;
    }
    if (this.#current === undefined || this.#current.isClosed) this.#current = undefined;
    if (this.#current === undefined) await this.#establish();
  }

  async #connect(): Promise<SocketConnection> {
    const url = await this.#deps.api.openSocketUrl();
    const connection = new SocketConnection(this.#deps.sockets(url), this);
    this.#sockets.add(connection);
    if (this.#stopping.signal.aborted) connection.close();
    try {
      await this.#untilHello(connection);
    } catch (error) {
      connection.close();
      this.#sockets.delete(connection);
      throw error;
    }
    return connection;
  }

  async #untilHello(connection: SocketConnection): Promise<void> {
    const timer = new AbortController();
    const late = this.#deps.clock.sleep(HELLO_TIMEOUT, timer.signal).then(() => {
      if (!timer.signal.aborted) throw new Error("no hello from Slack in time");
    });
    try {
      await Promise.race([connection.ready, late]);
    } finally {
      timer.abort();
    }
  }
}
