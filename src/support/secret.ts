import { SlackConfigError } from "./errors.js";

/** A secret as text, or a function that reads it each time (a rotated or vaulted one). */
export type SecretSource = string | (() => string | Promise<string>);

/** The secret's current text; an empty or missing one fails closed. */
export async function resolveSecret(source: SecretSource, name: string): Promise<string> {
  const value = typeof source === "string" ? source : await source();
  if (typeof value !== "string" || value === "") throw new SlackConfigError(name);
  return value;
}
