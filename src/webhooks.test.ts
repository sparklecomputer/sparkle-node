/// <reference types="bun-types" />
import { describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { Sparkle, SparkleSignatureError, type WebhookHeaders } from "./index.js";

const secret = "whsec_test_secret";
const body = JSON.stringify({
  id: "evt_1",
  object: "event",
  type: "webhook.ping",
  livemode: false,
  created_at: "2026-12-03T15:04:05Z",
  data: {},
});

function sign(payload: string, t: number, key = secret): string {
  return createHmac("sha256", key).update(`${t}.${payload}`).digest("hex");
}

const now = () => Math.floor(Date.now() / 1000);

function rejection(payload: string, headers: WebhookHeaders): Promise<unknown> {
  return Sparkle.webhooks.verify(payload, headers, secret).then(
    () => undefined,
    (error: unknown) => error
  );
}

describe("Sparkle.webhooks.verify", () => {
  it("returns the event when the signature matches", async () => {
    const t = now();
    const headers = new Headers({ "Sparkle-Signature": `t=${t},v1=${sign(body, t)}` });

    const event = await Sparkle.webhooks.verify(body, headers, secret);

    expect(event.type).toBe("webhook.ping");
    expect(event.id).toBe("evt_1");
  });

  it("verifies raw bytes and Node's lowercase header objects", async () => {
    const t = now();
    const headers = { "sparkle-signature": `t=${t},v1=${sign(body, t)}` };

    const event = await Sparkle.webhooks.verify(new TextEncoder().encode(body), headers, secret);

    expect(event.id).toBe("evt_1");
  });

  it("rejects a tampered body", async () => {
    const t = now();
    const headers = { "sparkle-signature": `t=${t},v1=${sign(body, t)}` };

    const error = await rejection(body.replace("evt_1", "evt_2"), headers);

    expect(error).toBeInstanceOf(SparkleSignatureError);
  });

  it("rejects a timestamp outside the tolerance, and takes a custom one", async () => {
    const t = now() - 301;
    const headers = { "sparkle-signature": `t=${t},v1=${sign(body, t)}` };

    const error = await rejection(body, headers);
    const event = await Sparkle.webhooks.verify(body, headers, secret, { toleranceSec: 600 });

    expect(error).toBeInstanceOf(SparkleSignatureError);
    expect(String(error)).toContain("tolerance");
    expect(event.id).toBe("evt_1");
  });

  it("accepts any matching v1 among several, as during a secret rotation", async () => {
    const t = now();
    const header = `t=${t},v1=${sign(body, t, "old_secret")},v1=nothex,v1=${sign(body, t)}`;

    const event = await Sparkle.webhooks.verify(body, { "sparkle-signature": header }, secret);

    expect(event.id).toBe("evt_1");
  });

  it("verifies with the old secret while a rotation overlaps, the new signature first", async () => {
    // The header the API sends for this body during an overlap of whsec_new over whsec_old, which
    // the API's own tests pin too.
    const header =
      "t=1764763200," +
      "v1=db7c62a9ca4b2490f760d3833fe8ac2fee7b9cf5963b0aed82427f3ca535ee1e," +
      "v1=192556f48f608757635d34653f5b63dd953e410ef962ea09e3a239a2f9144c6b";
    const payload = JSON.stringify({ type: "webhook.ping" });
    const headers = { "sparkle-signature": header };
    const anyTime = { toleranceSec: Number.POSITIVE_INFINITY };

    const event = await Sparkle.webhooks.verify(payload, headers, "whsec_old", anyTime);
    const rejected = await Sparkle.webhooks.verify(payload, headers, "whsec_other", anyTime).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(event.type).toBe("webhook.ping");
    expect(rejected).toBeInstanceOf(SparkleSignatureError);
  });

  it("refuses an empty secret, which anyone can sign with", async () => {
    const t = now();
    const headers = { "sparkle-signature": `t=${t},v1=${sign(body, t, "")}` };

    const error = await Sparkle.webhooks.verify(body, headers, "").catch((e: unknown) => e);

    expect(String(error)).toBe("Error: The webhook secret is empty.");
  });

  it("rejects a missing or malformed header", async () => {
    for (const header of [undefined, "v1=abcd", `t=${now()}`, `t=soon,v1=${sign(body, now())}`]) {
      const error = await rejection(body, { "sparkle-signature": header });

      expect(error).toBeInstanceOf(SparkleSignatureError);
    }
  });
});
