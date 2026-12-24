import { refText } from "../channel/message-ref.js";
import { OnceLedger } from "../support/once-ledger.js";
import type { Verdict } from "./answer-refusal.js";
import { DispatchOutcome } from "./dispatch-outcome.js";
import { cardOf, type Verified } from "./person-teller.js";

/** What was said to whom, in this process: a person is told of a closed request once, and of an outage once. */
export class ToldPeople {
  readonly #told: OnceLedger<void>;

  constructor(
    memory: number,
    private readonly say: (inbound: Verified, text: string) => Promise<void>,
  ) {
    this.#told = new OnceLedger(memory);
  }

  /**
   * Tells the person of `verdict`, when it has words for them. A failure is told once for an answer, and once for a card and an
   * `outage`, however many of the person's answers fail in it; every other refusal is told each time, for they may write it better.
   */
  tell(inbound: Verified, { outcome, text }: Verdict, outage: number): Promise<void> {
    if (text === undefined) return Promise.resolve();
    const say = (): Promise<void> => this.say(inbound, text);
    const person = `${refText(cardOf(inbound))} ${inbound.actor.id}`;
    if (outcome === DispatchOutcome.Closed || outcome === DispatchOutcome.Duplicate)
      return this.#once(`closed ${person}`, say);
    if (outcome !== DispatchOutcome.Failed) return say();
    return this.#once(`${inbound.key} ${text}`, () =>
      this.#once(`${String(outage)} ${person} ${text}`, say),
    );
  }

  #once(key: string, say: () => Promise<void>): Promise<void> {
    return this.#told.run(key, say, () => true);
  }
}
