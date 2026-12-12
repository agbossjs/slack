import type { SlackWebSocket, WebSocketFactory } from "../../src/index.js";

type Listener = (event: { readonly data: unknown }) => void;

/** A WebSocket the test drives: it receives what Slack would send and records what the package sends. */
export class FakeSocket implements SlackWebSocket {
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  closeCalls = 0;
  readonly #listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closeCalls += 1;
    this.closed = true;
  }

  addEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  /** Slack says something. */
  receive(message: Record<string, unknown>): void {
    this.#emit("message", { data: JSON.stringify(message) });
  }

  /** Something that is not a JSON text frame. */
  receiveRaw(data: unknown): void {
    this.#emit("message", { data });
  }

  /** The connection fails. */
  fail(): void {
    this.#emit("error", { data: undefined });
  }

  hello(): void {
    this.receive({ type: "hello" });
  }

  /** The connection drops from Slack's side. */
  drop(): void {
    this.#emit("close", { data: undefined });
  }

  #emit(type: string, event: { readonly data: unknown }): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }
}

/** A factory that remembers every socket it opened, in order. */
export class FakeSockets {
  readonly opened: FakeSocket[] = [];

  readonly factory: WebSocketFactory = (url) => {
    const socket = new FakeSocket(url);
    this.opened.push(socket);
    return socket;
  };
}

/** Lets pending promise chains run: the package's awaits are all microtasks or immediate. */
export async function settle(rounds = 10): Promise<void> {
  for (let round = 0; round < rounds; round += 1)
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
}
