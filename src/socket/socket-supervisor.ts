import { seconds } from "@agboss/core/units";
import type { SlackApiClient } from "../client/slack-api.js";
import { DispatchOutcome } from "../dispatch/dispatch-outcome.js";
import type { SlackDispatcher } from "../dispatch/slack-dispatcher.js";
import { inboundOf, type SlackInbound } from "../dispatch/slack-inbound.js";
import type { SlackClock } from "../support/clock.js";
import type { SlackLogger } from "../support/logger.js";
import { errorName } from "../support/logger.js";
import { SocketHelloTimeoutError } from "./socket-hello-timeout-error.js";
import { SocketStoppingError } from "./socket-stopping-error.js";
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

/** What an envelope asks; one of a type this package does not answer (a slash command), or with no payload, asks nothing. */
const inboundIn = ({ type, payload }: Envelope): SlackInbound =>
  ANSWERED_TYPES.has(type) && payload !== undefined ? inboundOf(payload) : { kind: "ignore" };

/**
 * Keeps one Socket Mode connection alive, from this process outwards (no inbound port): opens it,
 * reconnects with backoff when it drops, opens the replacement before closing the old one when Slack
 * asks for a refresh, and on `stop()` lets the answers in flight be recorded and acknowledged, then closes every socket.
 * An envelope is acknowledged when its answer is recorded or never can be; Slack sends an event again that is not.
 */
export class SocketSupervisor implements ConnectionHandlers {
  readonly #deps: SupervisorDeps;
  readonly #stopping = new AbortController();
  readonly #sockets = new Set<SocketConnection>();
  readonly #tasks = new Set<Promise<unknown>>();
  readonly #answering = new Set<Promise<unknown>>();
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
    await Promise.allSettled([...this.#answering]); // nothing new is taken once it is stopping
    for (const socket of this.#sockets) socket.close();
    while (this.#tasks.size > 0) await Promise.allSettled([...this.#tasks]);
    await this.#deps.dispatcher.settled();
  }

  onEnvelope(connection: SocketConnection, envelope: Envelope): void {
    if (this.#stopping.signal.aborted) return;
    const receivedAt = this.#deps.clock.now();
    const answering = this.#deps.dispatcher
      .dispatch(inboundIn(envelope), { transport: "socket", receivedAt })
      .then((outcome) => {
        if (outcome !== DispatchOutcome.Failed) connection.ack(envelope.id);
      });
    this.#answering.add(answering);
    // Stryker disable next-line ArrowFunction: only bounds memory in #answering; stop() awaits Promise.allSettled on already-settled promises
    void answering.finally(() => this.#answering.delete(answering));
  }

  onDisconnect(connection: SocketConnection, reason: string | undefined): void {
    if (reason !== "refresh_requested" || connection !== this.#current || this.#replacing) return;
    this.#spawn(this.#replace(connection));
  }

  onClosed(connection: SocketConnection): void {
    // Stryker disable next-line CallExpression: only bounds the set `stop()` closes; closing a closed socket does nothing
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
      } catch (error) {
        this.#deps.logger.warn("slack.socket-connect-failed", {
          attempt: failures + 1,
          reason: errorName(error),
        });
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
    if (this.#current === undefined) await this.#establish();
  }

  async #connect(): Promise<SocketConnection> {
    const url = await this.#deps.api.openSocketUrl();
    if (this.#stopping.signal.aborted) throw new SocketStoppingError();
    const connection = new SocketConnection(this.#deps.sockets(url), this);
    this.#sockets.add(connection);
    try {
      await this.#untilHello(connection);
    } catch (error) {
      connection.close();
      throw error;
    }
    return connection;
  }

  async #untilHello(connection: SocketConnection): Promise<void> {
    const timer = new AbortController();
    // once the race is over `late` is settled whatever it does: aborting the timer resolves it, unobserved
    const late = this.#deps.clock.sleep(HELLO_TIMEOUT, timer.signal).then(() => {
      throw new SocketHelloTimeoutError();
    });
    try {
      await Promise.race([connection.ready, late]);
    } finally {
      timer.abort();
    }
  }
}
