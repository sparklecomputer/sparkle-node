/// <reference types="bun-types" />
import { describe, expect, it } from "bun:test";
import { Sparkle, SparkleError, type SparkleEvent } from "./index.js";
import { parseServerSentEvents, type ServerSentEvent } from "./stream.js";
import { json, mockFetch, sse } from "./test/mock-fetch.js";

function bodyOf(chunks: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

async function parse(chunks: Array<string | Uint8Array>): Promise<ServerSentEvent[]> {
  return Array.fromAsync(parseServerSentEvents(bodyOf(chunks)));
}

function event(id: string): SparkleEvent {
  return {
    id,
    object: "event",
    type: "webhook.ping",
    livemode: false,
    created_at: "2026-12-03T15:04:05Z",
    data: {},
  };
}

// Only the envelope fields the stream reads: the tests never look inside data.
function ended(id: string) {
  return {
    id,
    object: "event",
    type: "conversation.ended",
    livemode: false,
    created_at: "",
    data: {},
  };
}

function frame(streamId: string, evt: { id: string; type: string }): string {
  return `id: ${streamId}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`;
}

/** A live stream that sends a heartbeat every `everyMs`, `count` times, then `last`, and stays open. */
function heartbeats(everyMs: number, count: number, last: string) {
  return sse([], true, async (send) => {
    for (let i = 0; i < count; i++) {
      await Bun.sleep(everyMs);
      send(": heartbeat\n\n");
    }
    send(last);
  });
}

describe("parseServerSentEvents", () => {
  it("reassembles events split across chunks, mid-field and mid-character", async () => {
    const bytes = new TextEncoder().encode("data: café\n\n");
    const split = bytes.indexOf(0xc3) + 1;

    const events = await parse([
      "id: 1-",
      "0\nev",
      "ent: moment.detected\nda",
      "ta: {}\n",
      "\n",
      bytes.slice(0, split),
      bytes.slice(split),
    ]);

    expect(events).toEqual([
      { id: "1-0", event: "moment.detected", data: "{}", retry: undefined },
      { id: "1-0", event: "message", data: "café", retry: undefined },
    ]);
  });

  it("accepts CRLF, CR and LF line endings, a CRLF split between chunks included", async () => {
    const events = await parse(["data: a\r", "\n\r\n", "data: b\r\rdata: c\n\n"]);

    expect(events.map((e) => e.data)).toEqual(["a", "b", "c"]);
  });

  it("joins multi-line data with newlines and keeps a value's other spaces", async () => {
    const events = await parse(['data: {\ndata:  "a": 1\ndata\ndata: }\n\n']);

    expect(events[0]?.data).toBe('{\n "a": 1\n\n}');
  });

  it("skips comments, a leading BOM and blocks without data, and keeps the last id", async () => {
    const events = await parse([
      "﻿: connected\n\n",
      "id: 7-0\nretry: 250\n\n",
      ": heartbeat\n\n",
      "data: x\n\n",
    ]);

    expect(events).toEqual([
      { id: "7-0", event: "message", data: undefined, retry: 250 },
      { id: "7-0", event: "message", data: "x", retry: undefined },
    ]);
  });

  it("drops an event the stream ends before finishing", async () => {
    expect(await parse(["data: done\n\n", "data: cut off"])).toHaveLength(1);
  });
});

describe("conversations.stream", () => {
  it("reconnects with Last-Event-ID after the stream drops, and exposes the id", async () => {
    const { fetch, sent } = mockFetch(
      sse([": connected\n\nretry: 0\n\n", frame("1-0", event("evt_1"))]),
      json(503, { title: "Unavailable", status: 503 }, { "Retry-After": "0" }),
      sse([frame("2-0", event("evt_2"))], true)
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const received: string[] = [];
    const stream = sparkle.conversations.stream("cnv_1");
    for await (const evt of stream) {
      received.push(evt.id);
      if (received.length === 2) break;
    }

    expect(received).toEqual(["evt_1", "evt_2"]);
    expect(stream.lastEventId).toBe("2-0");
    expect(sent.map((r) => r.headers.get("Last-Event-ID"))).toEqual([null, "1-0", "1-0"]);
    expect(sent[0]?.url).toBe("https://api.sparkle.ai/public/v1/conversations/cnv_1/stream");
    expect(sent[0]?.headers.get("X-API-Key")).toBe("spk_test_key");
    expect(sent[2]?.signal?.aborted).toBe(true);
  });

  it("resumes from the lastEventId it is given", async () => {
    const { fetch, sent } = mockFetch(sse([frame("5-0", event("evt_5"))], true));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    for await (const evt of sparkle.conversations.stream("cnv_1", { lastEventId: "4-0" })) {
      expect(evt.id).toBe("evt_5");
      break;
    }

    expect(sent[0]?.headers.get("Last-Event-ID")).toBe("4-0");
  });

  it("throws a non-retryable error instead of reconnecting", async () => {
    const { fetch, sent } = mockFetch(
      json(404, { title: "Not Found", status: 404, code: "not_found.conversation", detail: "x" })
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const error = await Array.fromAsync(sparkle.conversations.stream("cnv_missing")).catch(
      (e: unknown) => e
    );

    expect(error).toBeInstanceOf(SparkleError);
    expect(error).toMatchObject({ status: 404, code: "not_found.conversation" });
    expect(sent).toHaveLength(1);
  });

  it("ends quietly when the caller's signal aborts", async () => {
    const controller = new AbortController();
    const { fetch } = mockFetch(sse([frame("1-0", event("evt_1"))], true));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const received: string[] = [];
    for await (const evt of sparkle.conversations.stream("cnv_1", { signal: controller.signal })) {
      received.push(evt.id);
      controller.abort();
    }

    expect(received).toEqual(["evt_1"]);
  });

  it("stops reconnecting when a reconnect is refused, and throws the refusal", async () => {
    const { fetch, sent } = mockFetch(
      sse(["retry: 0\n\n", frame("1-0", event("evt_1"))]),
      json(401, { title: "Unauthorized", status: 401, code: "auth.invalid_api_key", detail: "x" })
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const received: string[] = [];
    const error = await (async () => {
      for await (const evt of sparkle.conversations.stream("cnv_1")) received.push(evt.id);
    })().catch((e: unknown) => e);

    expect(received).toEqual(["evt_1"]);
    expect(error).toMatchObject({ name: "SparkleError", status: 401 });
    expect(sent).toHaveLength(2);
  });

  it("reconnects after idleTimeoutMs of silence, resuming after the last event", async () => {
    const { fetch, sent } = mockFetch(
      sse(["retry: 0\n\n", frame("1-0", event("evt_1"))], true),
      sse([frame("2-0", event("evt_2"))], true)
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const received: string[] = [];
    for await (const evt of sparkle.conversations.stream("cnv_1", { idleTimeoutMs: 20 })) {
      received.push(evt.id);
      if (received.length === 2) break;
    }

    expect(received).toEqual(["evt_1", "evt_2"]);
    expect(sent[0]?.signal?.aborted).toBe(true);
    expect(sent[1]?.headers.get("Last-Event-ID")).toBe("1-0");
  });

  it("stays connected while heartbeats arrive within idleTimeoutMs", async () => {
    const { fetch, sent } = mockFetch(heartbeats(10, 6, frame("1-0", event("evt_1"))));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    for await (const evt of sparkle.conversations.stream("cnv_1", { idleTimeoutMs: 40 })) {
      expect(evt.id).toBe("evt_1");
      break;
    }

    expect(sent).toHaveLength(1);
  });

  it("ends after conversation.ended, unless closeOnEnd is false", async () => {
    const frames = [frame("1-0", event("evt_1")), frame("2-0", ended("evt_2"))];
    const { fetch, sent } = mockFetch(
      sse(frames, true),
      sse([...frames, frame("3-0", event("evt_3"))], true)
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const closed = await Array.fromAsync(sparkle.conversations.stream("cnv_1"));
    const kept: string[] = [];
    for await (const evt of sparkle.conversations.stream("cnv_1", { closeOnEnd: false })) {
      kept.push(evt.id);
      if (kept.length === 3) break;
    }

    expect(closed.map((e) => e.type)).toEqual(["webhook.ping", "conversation.ended"]);
    expect(sent[0]?.signal?.aborted).toBe(true);
    expect(kept).toEqual(["evt_1", "evt_2", "evt_3"]);
    expect(sent).toHaveLength(2);
  });
});

describe("events.stream", () => {
  it("goes on after conversation.ended, resumes from its start, and yields stream.reset", async () => {
    const reset = 'id: 4-1\nevent: stream.reset\ndata: {"type":"stream.reset"}\n\n';
    const { fetch, sent } = mockFetch(
      // The API sends where the stream starts before any event, to resume from if it drops.
      sse(["retry: 0\nid: 1-0\n\n"]),
      sse([reset, frame("5-0", ended("evt_5")), frame("6-0", event("evt_6"))], true)
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const received: string[] = [];
    const stream = sparkle.events.stream();
    for await (const evt of stream) {
      received.push(evt.type === "stream.reset" ? evt.type : evt.id);
      if (received.length === 3) break;
    }

    expect(received).toEqual(["stream.reset", "evt_5", "evt_6"]);
    expect(stream.lastEventId).toBe("6-0");
    expect(sent.map((r) => r.headers.get("Last-Event-ID"))).toEqual([null, "1-0"]);
  });
});

describe("conversations.relay", () => {
  const url = "https://app.example.com/conversations/cnv_1/stream";

  it("passes the stream through byte for byte, resuming after the browser's Last-Event-ID", async () => {
    const chunks = [": connected\n\n", frame("2-0", event("evt_2")), ": heartbeat\n\n"];
    const { fetch, sent } = mockFetch(sse(chunks));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const response = await sparkle.conversations.relay(
      "cnv_1",
      new Request(url, { headers: { "Last-Event-ID": "1-0", Cookie: "session=secret" } })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    expect(response.headers.get("Cache-Control")).toContain("no-transform");
    expect(await response.text()).toBe(chunks.join(""));
    expect(sent[0]?.url).toBe("https://api.sparkle.ai/public/v1/conversations/cnv_1/stream");
    expect(sent[0]?.headers.get("Last-Event-ID")).toBe("1-0");
    expect(sent[0]?.headers.get("X-API-Key")).toBe("spk_test_key");
    expect(sent[0]?.headers.has("Cookie")).toBe(false);
  });

  it("passes a refusal through with its status and body", async () => {
    const problem = { status: 404, code: "not_found.conversation" };
    const { fetch, sent } = mockFetch(json(404, problem));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const response = await sparkle.conversations.relay("cnv_missing", new Request(url));

    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(await response.json()).toEqual(problem);
    expect(sent).toHaveLength(1);
  });

  it("closes the API connection when the browser's request aborts", async () => {
    const browser = new AbortController();
    const { fetch, sent } = mockFetch(sse([": connected\n\n"], true));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    await sparkle.conversations.relay("cnv_1", new Request(url, { signal: browser.signal }));
    expect(sent[0]?.signal?.aborted).toBe(false);
    browser.abort();

    expect(sent[0]?.signal?.aborted).toBe(true);
  });

  it("rejects with a SparkleError when the API gives no response", async () => {
    const { fetch } = mockFetch(new Error("connection refused"));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const error = await sparkle.conversations
      .relay("cnv_1", new Request(url))
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ name: "SparkleError", status: 0, code: "network.error" });
  });
});
