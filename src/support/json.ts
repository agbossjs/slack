/** A parsed JSON object whose members are unknown until a guard has read them. */
export type JsonObject = Readonly<Record<string, unknown>>;

/** The value as an object (never an array or null), or `undefined`. */
export function asObject(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

/** The value as a non-empty text, or `undefined`. */
export function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Parses JSON text into an object; `undefined` when it is no JSON, no object, or no text (`null`). */
export function parseObject(text: string | null): JsonObject | undefined {
  try {
    return asObject(JSON.parse(String(text)));
  } catch {
    return undefined;
  }
}
