import type { VirtualClock } from "@agboss/core/testing";
import type { SlackClock } from "../../src/index.js";

/** A clock that counts the sleeps still waiting: a timer left behind shows as a count above zero. */
export class WatchedClock implements SlackClock {
  readonly #active = new Set<symbol>();

  constructor(readonly inner: VirtualClock) {}

  get pending(): number {
    return this.#active.size;
  }

  now(): Date {
    return this.inner.now();
  }

  sleep(delay: Parameters<VirtualClock["sleep"]>[0], signal?: AbortSignal): Promise<void> {
    const id = Symbol("sleep");
    this.#active.add(id);
    signal?.addEventListener("abort", () => this.#active.delete(id));
    return this.inner.sleep(delay, signal).finally(() => this.#active.delete(id));
  }
}
