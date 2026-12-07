// Webhook signature verification on Web Crypto, so the same code runs in Node, Bun, Deno, browsers
// and edge runtimes such as Cloudflare Workers.
import { SparkleSignatureError } from "./errors.js";
import type { SparkleEvent } from "./types.js";

/** A request's headers: a fetch `Headers`, or Node's object with lowercase names. */
export type WebhookHeaders = Headers | Record<string, string | string[] | undefined>;

export interface VerifyOptions {
  /** How far the signature's timestamp may be from this clock, in seconds; 300 when absent. */
  toleranceSec?: number;
}

const encoder = new TextEncoder();

/**
 * Checks a delivery's `Sparkle-Signature` and returns its event. Pass the body exactly as it
 * arrived, before any JSON parsing: re-encoded JSON won't match. Throws SparkleSignatureError when
 * the header is missing or malformed, no `v1` matches, or the timestamp is outside the tolerance. An
 * empty secret throws a plain Error: the mistake is in your configuration, not the delivery.
 */
export async function verifyWebhook(
  payload: string | Uint8Array,
  headers: WebhookHeaders,
  secret: string,
  { toleranceSec = 300 }: VerifyOptions = {}
): Promise<SparkleEvent> {
  // Anyone can sign with an empty key, and not every runtime refuses one.
  if (!secret) throw new Error("The webhook secret is empty.");
  const header = readHeader(headers, "sparkle-signature");
  if (!header) throw new SparkleSignatureError("The Sparkle-Signature header is missing.");

  let timestamp: string | undefined;
  const signatures: Uint8Array[] = [];
  for (const part of header.split(",")) {
    const separator = part.indexOf("=");
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "t") timestamp = value;
    if (key === "v1") {
      const signature = fromHex(value);
      if (signature) signatures.push(signature);
    }
  }
  if (timestamp === undefined || !/^\d+$/.test(timestamp)) {
    throw new SparkleSignatureError("The Sparkle-Signature header has no valid timestamp.");
  }
  if (signatures.length === 0) {
    throw new SparkleSignatureError("The Sparkle-Signature header has no valid v1 signature.");
  }
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > toleranceSec) {
    throw new SparkleSignatureError(
      `The signature's timestamp is outside the ${toleranceSec}s tolerance.`
    );
  }

  const body = typeof payload === "string" ? encoder.encode(payload) : payload;
  const prefix = encoder.encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix);
  signed.set(body, prefix.length);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
  if (!signatures.some((signature) => constantTimeEqual(signature, expected))) {
    throw new SparkleSignatureError("No v1 signature matches the payload.");
  }

  const text = typeof payload === "string" ? payload : new TextDecoder().decode(payload);
  return JSON.parse(text) as SparkleEvent;
}

function readHeader(headers: WebhookHeaders, name: string): string | undefined {
  // Duck-typed: a framework's own Headers class fails instanceof against the global one.
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  for (const [key, value] of Object.entries(
    headers as Record<string, string | string[] | undefined>
  )) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? value.join(",") : value;
  }
  return undefined;
}

function fromHex(hex: string): Uint8Array | undefined {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return undefined;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) {
    difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return difference === 0;
}
