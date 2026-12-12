/**
 * A bounded memory of work by key: one run per key at a time, a finished one remembered while it
 * stays among the newest `capacity`. A key whose work should run again (it failed) is forgotten.
 */
export class OnceLedger<TValue> {
  readonly #entries = new Map<string, Promise<TValue>>();

  constructor(readonly capacity: number) {}

  /** The work's result: this call's, or the earlier call's when the key is remembered or running. */
  run(key: string, work: () => Promise<TValue>, keep: (value: TValue) => boolean): Promise<TValue> {
    const known = this.#entries.get(key);
    if (known !== undefined) return known;
    const started = work().then(
      (value) => {
        if (!keep(value)) this.#entries.delete(key);
        return value;
      },
      (error: unknown) => {
        this.#entries.delete(key);
        throw error;
      },
    );
    this.#entries.set(key, started);
    this.#evict();
    return started;
  }

  #evict(): void {
    for (const key of this.#entries.keys()) {
      if (this.#entries.size <= this.capacity) return;
      this.#entries.delete(key);
    }
  }
}
