import { asObject, parseObject, textOf, type JsonObject } from "../support/json.js";
import type { SlackWebSocket } from "./slack-websocket.js";

/** One Socket Mode message that wants an answer: acknowledge it, then act on its payload. */
export interface Envelope {
  readonly id: string;
  readonly type: string;
  readonly payload: JsonObject | undefined;
}

export interface ConnectionHandlers {
  onEnvelope(connection: SocketConnection, envelope: Envelope): void;
  /** Slack says it is about to close this socket (`refresh_requested`, `warning`, …). */
  onDisconnect(connection: SocketConnection, reason: string): void;
  onClosed(connection: SocketConnection): void;
}

/**
 * One Socket Mode WebSocket: reads Slack's messages, acknowledges envelopes, and tells when it has
 * said `hello` (the connection is live) or has closed.
 */
export class SocketConnection {
  readonly #socket: SlackWebSocket;
  readonly #handlers: ConnectionHandlers;
  #closed = false;
  #failReady: (reason: Error) => void = () => undefined;
  /** Resolves on Slack's `hello`; rejects when the socket closes or fails first. */
  readonly ready: Promise<void>;

  constructor(socket: SlackWebSocket, handlers: ConnectionHandlers) {
    this.#socket = socket;
    this.#handlers = handlers;
    this.ready = new Promise<void>((resolve, reject) => {
      this.#failReady = reject;
      socket.addEventListener("message", (event) => {
        const message = typeof event.data === "string" ? parseObject(event.data) : undefined;
        if (message === undefined) return;
        if (message.type === "hello") resolve();
        else this.#route(message, handlers);
      });
      socket.addEventListener("close", () => {
        this.#markClosed();
      });
      socket.addEventListener("error", () => {
        this.#markClosed();
      });
    });
    // a socket that never says hello is reported by `ready`'s consumer; this keeps it from being unhandled
    this.ready.catch(() => undefined);
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  /** Tells Slack the envelope is received: its answer must not wait for the work. */
  ack(envelopeId: string): void {
    if (!this.#closed) this.#socket.send(JSON.stringify({ envelope_id: envelopeId }));
  }

  close(): void {
    if (this.#closed) return;
    this.#markClosed();
    this.#socket.close();
  }

  /** Once: whoever closed it, the supervisor hears of it a single time. */
  #markClosed(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#failReady(new Error("the socket closed before hello"));
    this.#handlers.onClosed(this);
  }

  #route(message: JsonObject, handlers: ConnectionHandlers): void {
    if (message.type === "disconnect") {
      handlers.onDisconnect(this, textOf(message.reason) ?? "unknown");
      return;
    }
    const id = textOf(message.envelope_id);
    const type = textOf(message.type);
    if (id !== undefined && type !== undefined)
      handlers.onEnvelope(this, { id, type, payload: asObject(message.payload) });
  }
}
