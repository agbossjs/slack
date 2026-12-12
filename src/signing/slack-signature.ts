import { createHmac, timingSafeEqual } from "node:crypto";

/** How old a signed request may be, either way: Slack's own guidance. */
export const SLACK_REPLAY_WINDOW_MS = 300_000;

/** Why a request is refused, or that it is genuine. */
export enum SignatureVerdict {
  Valid = "valid",
  /** No signature or no timestamp header. */
  Missing = "missing",
  /** A header that is not in Slack's format. */
  Malformed = "malformed",
  /** The signature is not the HMAC of the body under the signing secret. */
  Mismatch = "mismatch",
  /** The timestamp is outside the replay window of the clock. */
  Stale = "stale",
}

export interface SignatureInput {
  readonly signingSecret: string;
  /** `X-Slack-Request-Timestamp`: epoch seconds. */
  readonly timestamp: string | undefined;
  /** `X-Slack-Signature`: `v0=<hex>`. */
  readonly signature: string | undefined;
  /** The body exactly as it came: the signature covers these bytes, not a re-serialized JSON. */
  readonly rawBody: string | Uint8Array;
  /** The runtime clock's now. */
  readonly now: Date;
}

const TIMESTAMP = /^\d{1,12}$/;
const SIGNATURE = /^v0=[0-9a-f]{64}$/;

/** The HMAC-SHA256 of `v0:<timestamp>:<body>` as Slack signs it, in bytes. */
function expectedDigest(secret: string, timestamp: string, body: Uint8Array): Buffer {
  return createHmac("sha256", secret).update(`v0:${timestamp}:`).update(body).digest();
}

/**
 * Checks a Slack request's signature (v0) and freshness; any doubt refuses. The comparison is in
 * constant time. The signature is checked before the window, so a forged request learns nothing from
 * the order.
 */
export function verifySlackSignature(input: SignatureInput): SignatureVerdict {
  const { timestamp, signature } = input;
  if (timestamp === undefined || signature === undefined) return SignatureVerdict.Missing;
  if (!TIMESTAMP.test(timestamp) || !SIGNATURE.test(signature)) return SignatureVerdict.Malformed;
  const body = typeof input.rawBody === "string" ? Buffer.from(input.rawBody) : input.rawBody;
  const given = Buffer.from(signature.slice(3), "hex");
  if (!timingSafeEqual(given, expectedDigest(input.signingSecret, timestamp, body)))
    return SignatureVerdict.Mismatch;
  const age = Math.abs(input.now.getTime() - Number(timestamp) * 1000);
  return age <= SLACK_REPLAY_WINDOW_MS ? SignatureVerdict.Valid : SignatureVerdict.Stale;
}
