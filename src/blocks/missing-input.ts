import type { HoldMissingInputAskDto, HoldMissingInputFieldDto } from "@agboss/core";
import { asObject } from "../support/json.js";

/** The keys of the ask of `HoldMissingInputTask`, sorted. */
const ASK_KEYS = "expected,fields,node,workflow";

const areTexts = (value: unknown): boolean =>
  Array.isArray(value) && value.every((one) => typeof one === "string");

function isField(value: unknown): value is HoldMissingInputFieldDto {
  const field = asObject(value);
  if (field === undefined) return false;
  const { producers, ...texts } = field;
  const names = [texts.field, texts.slot, texts.dtoName];
  return names.every((one) => typeof one === "string") && areTexts(producers);
}

function isAsk(ask: object): ask is HoldMissingInputAskDto {
  if (Object.keys(ask).sort().join() !== ASK_KEYS) return false;
  const { workflow, node, fields, expected } = ask as Record<string, unknown>;
  return (
    typeof workflow === "string" &&
    typeof node === "string" &&
    areTexts(fields) &&
    Array.isArray(expected) &&
    expected.length > 0 &&
    expected.every(isField)
  );
}

/**
 * The ask of the core's `HoldMissingInputTask` (agbossjs/agboss#1571), known by its exact shape: a `send` is not told
 * its pause's target. It asks for a value, so its card has no Approve / Reject and says how to answer.
 */
export function missingInputOf(input: unknown): HoldMissingInputAskDto | undefined {
  const ask = asObject(input);
  return ask !== undefined && isAsk(ask) ? ask : undefined;
}

/** What the card shows of the ask: where, then one entry per missing field — its shape, its slot, who should have written it. */
export function missingInputFacts(ask: HoldMissingInputAskDto): [string, string][] {
  const expected = ask.expected.map(({ field, slot, dtoName, producers }): [string, string] => {
    const from = producers.length === 0 ? "" : `, from ${producers.join(", ")}`;
    return [field, `${dtoName} (slot ${slot}${from})`];
  });
  return [["workflow", ask.workflow], ["node", ask.node], ...expected];
}

/** How a person answers the ask: the value itself when one field is missing, else one JSON object of every field. */
export function howToAnswer(ask: HoldMissingInputAskDto): string {
  const shape = `{${ask.expected.map(({ field }) => `${JSON.stringify(field)}: …`).join(", ")}}`;
  const plain = ask.expected.length === 1 ? "the value, or with " : "";
  return `To answer, reply in this thread with ${plain}JSON: ${shape}`;
}
