import type { W3CTraceContext } from "@agboss/core";
import { asObject, parseObject, textOf } from "../support/json.js";
import { inboundOf, type SlackInbound } from "../dispatch/slack-inbound.js";

/** An HTTP request as the route hands it over: header names in any case, the body untouched. */
export interface SlackWebhookRequest {
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** The raw bytes (or their text) Slack sent: the signature covers exactly these. */
  readonly body: string | Uint8Array;
}

export interface SlackWebhookResponse {
  readonly status: number;
  readonly body?: string;
  readonly contentType?: string;
}

/** What a signed request holds. */
export type PayloadRead =
  | { readonly kind: "challenge"; readonly challenge: string }
  | { readonly kind: "inbound"; readonly inbound: SlackInbound }
  | { readonly kind: "unreadable" };

/** A header's value (the first of several) whatever the case of its name. */
export function headerOf(request: SlackWebhookRequest, name: string): string | undefined {
  const value = Object.entries(request.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return typeof value === "string" ? value : value?.[0];
}

/**
 * The W3C trace context a request came with (#1611): Slack sends none itself, but a proxy or a collector in front of
 * the route may, and the resume then continues that trace. Passed as it came: the core ignores one that is not valid.
 */
export function traceContextOf(request: SlackWebhookRequest): W3CTraceContext | undefined {
  const traceparent = headerOf(request, "traceparent");
  if (traceparent === undefined || traceparent === "") return undefined;
  const tracestate = headerOf(request, "tracestate");
  return tracestate === undefined || tracestate === ""
    ? { traceparent }
    : { traceparent, tracestate };
}

/** Interactivity posts `payload=<json>` as a form; the Events API posts JSON. */
function jsonOf(request: SlackWebhookRequest): ReturnType<typeof parseObject> {
  const body =
    typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body);
  const isForm = headerOf(request, "content-type")?.startsWith("application/x-www-form-urlencoded");
  return parseObject(isForm === true ? new URLSearchParams(body).get("payload") : body);
}

/** Reads a request whose signature has been checked. */
export function payloadOf(request: SlackWebhookRequest): PayloadRead {
  const payload = asObject(jsonOf(request));
  if (payload === undefined) return { kind: "unreadable" };
  const challenge = textOf(payload.challenge);
  if (payload.type === "url_verification" && challenge !== undefined)
    return { kind: "challenge", challenge };
  return { kind: "inbound", inbound: inboundOf(payload) };
}
