/// <reference types="bun-types" />
import { afterEach, describe, expect, it } from "bun:test";
import { Sparkle, SparkleError } from "./index.js";
import { json, mockFetch } from "./test/mock-fetch.js";

const conversation = { id: "cnv_1", status: "live" };
const unavailable = () => json(503, { title: "Unavailable", status: 503 }, { "Retry-After": "0" });

// A fetch that never answers on its own, only rejecting once its request is aborted.
function hang(_url: string, init: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  });
}

/** Where a client made with `baseUrl` sends GET /me. */
async function urlWith(baseUrl: string | undefined) {
  const { fetch, sent } = mockFetch(json(200, {}));
  await new Sparkle("spk_test_key", { fetch, baseUrl }).me.get();
  return sent[0]?.url;
}

/** The X-Organization-ID a client made with `organizationId` sends on a call, a stream and a relay. */
async function organizationsWith(organizationId: string | undefined) {
  const { fetch, sent } = mockFetch(json(200, {}), json(400, {}), json(400, {}));
  const { conversations, me } = new Sparkle("pat_key", { fetch, organizationId });
  await me.get();
  await Array.fromAsync(conversations.stream("cnv_1")).catch(() => undefined);
  await conversations.relay("cnv_1", new Request("https://app.example.com/stream"));
  return sent.map((r) => r.headers.get("X-Organization-ID"));
}

function page(ids: string[], endCursor: string | null) {
  return json(200, {
    items: ids.map((id) => ({ id })),
    page_info: {
      start_cursor: null,
      end_cursor: endCursor,
      has_next_page: endCursor !== null,
      has_previous_page: false,
    },
  });
}

describe("retries", () => {
  it("retries a 5xx with the same Idempotency-Key, honouring Retry-After", async () => {
    const { fetch, sent } = mockFetch(unavailable(), unavailable(), json(200, conversation));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const ended = await sparkle.conversations.end("cnv_1");

    expect(ended.id).toBe("cnv_1");
    expect(sent).toHaveLength(3);
    const keys = sent.map((r) => r.headers.get("Idempotency-Key"));
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(keys).size).toBe(1);
  });

  it("retries a 409 for a key still in progress, and fails at once on any other 409", async () => {
    // Retry-After keeps the test fast; the API sends none, so a real retry backs off.
    const inProgress = json(
      409,
      { title: "Conflict", status: 409, code: "conflict.idempotency_key" },
      { "Retry-After": "0" }
    );
    const { fetch, sent } = mockFetch(
      inProgress,
      json(200, conversation),
      json(409, { title: "Conflict", status: 409, code: "conflict.custom_moment_name" })
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const ended = await sparkle.conversations.end("cnv_1");
    const error = await sparkle.moments
      .create({ name: "pricing_objection", when: "x" })
      .catch((e: unknown) => e);

    expect(ended.id).toBe("cnv_1");
    expect(sent[0]?.headers.get("Idempotency-Key")).toBe(sent[1]?.headers.get("Idempotency-Key"));
    expect(error).toMatchObject({ status: 409, isRetryable: false });
    expect(sent).toHaveLength(3);
  });

  it("rejects a 2xx whose body isn't JSON with a SparkleError, without retrying", async () => {
    const { fetch, sent } = mockFetch(
      new Response("<html>gateway</html>", { status: 200, headers: { "X-Request-ID": "req_3" } })
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const error = await sparkle.conversations.get("cnv_1").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SparkleError);
    expect(error).toMatchObject({
      status: 200,
      code: "response.invalid_json",
      requestId: "req_3",
      isRetryable: false,
    });
    expect(sent).toHaveLength(1);
  });

  it("sends the caller's Idempotency-Key, and a fresh one on each new call", async () => {
    const { fetch, sent } = mockFetch(json(200, conversation), json(200, conversation));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    await sparkle.conversations.end("cnv_1", { idempotencyKey: "end-cnv_1" });
    await sparkle.conversations.end("cnv_1");

    expect(sent[0]?.headers.get("Idempotency-Key")).toBe("end-cnv_1");
    expect(sent[1]?.headers.get("Idempotency-Key")).not.toBe("end-cnv_1");
  });

  it("retries a network failure with backoff, then gives up after maxRetries", async () => {
    const { fetch, sent } = mockFetch(new TypeError("fetch failed"), unavailable());
    const sparkle = new Sparkle("spk_test_key", { fetch, maxRetries: 1 });

    const error = await sparkle.conversations.get("cnv_1").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SparkleError);
    expect(error).toMatchObject({ status: 503, isRetryable: true });
    expect(sent).toHaveLength(2);
    expect(sent[0]?.headers.has("Idempotency-Key")).toBe(false);
  });

  it("fails at once on a 4xx, with the problem's fields", async () => {
    const { fetch, sent } = mockFetch(
      json(422, {
        type: "https://sparkle.ai/errors/validation",
        title: "Validation failed",
        status: 422,
        detail: "title is too long",
        code: "validation.max_length",
        request_id: "req_1",
        timestamp: "2026-12-03T15:04:05Z",
      })
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const error = await sparkle.conversations.create({ title: "x" }).catch((e: unknown) => e);

    expect(error).toMatchObject({
      name: "SparkleError",
      type: "https://sparkle.ai/errors/validation",
      title: "Validation failed",
      status: 422,
      detail: "title is too long",
      code: "validation.max_length",
      requestId: "req_1",
      isRetryable: false,
    });
    expect(sent).toHaveLength(1);
  });

  it("does not wait out a Retry-After longer than a minute", async () => {
    const { fetch, sent } = mockFetch(
      new Response("slow down", {
        status: 429,
        headers: { "Retry-After": "120", "X-Request-ID": "req_9" },
      })
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const error = await sparkle.conversations.get("cnv_1").catch((e: unknown) => e);

    expect(error).toMatchObject({ status: 429, retryAfter: 120, requestId: "req_9" });
    expect(sent).toHaveLength(1);
  });

  it("times out an attempt as a retryable network error", async () => {
    const sparkle = new Sparkle("spk_test_key", { fetch: hang, timeoutMs: 5, maxRetries: 0 });

    const error = await sparkle.conversations.get("cnv_1").catch((e: unknown) => e);

    expect(error).toMatchObject({ status: 0, code: "network.timeout", isRetryable: true });
  });

  it("takes a request's timeoutMs over the client's", async () => {
    const sparkle = new Sparkle("spk_test_key", { fetch: hang, maxRetries: 0 });

    const error = await sparkle.conversations
      .get("cnv_1", { timeoutMs: 5 })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      code: "network.timeout",
      detail: "The request timed out after 5 ms.",
    });
  });
});

describe("a redirect", () => {
  it("is never followed, so the API key stays with the API", async () => {
    const leaked: (string | null)[] = [];
    using elsewhere = Bun.serve({
      port: 0,
      fetch: (request) => {
        leaked.push(request.headers.get("X-API-Key"));
        return Response.json({});
      },
    });
    let requests = 0;
    using api = Bun.serve({
      port: 0,
      fetch: () => {
        requests++;
        return Response.redirect(elsewhere.url.href, 307);
      },
    });
    const { conversations } = new Sparkle("spk_test_key", { baseUrl: api.url.href });

    const calls = [
      () => conversations.get("cnv_1"),
      () => conversations.end("cnv_1"),
      () => conversations.stream("cnv_1")[Symbol.asyncIterator]().next(),
      () => conversations.relay("cnv_1", new Request("https://app.example.com/stream")),
    ];
    for (const call of calls) {
      const error = await call().then(
        () => undefined,
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(SparkleError);
      expect(error).toMatchObject({ status: 307, code: "response.redirect", isRetryable: false });
    }

    expect(leaked).toEqual([]);
    expect(requests).toBe(calls.length);
  });

  it("fails at once where the browser hides its status", async () => {
    const opaque = Object.defineProperties(new Response(null), {
      type: { value: "opaqueredirect" },
      status: { value: 0 },
      ok: { value: false },
    });
    const { fetch, sent } = mockFetch(opaque);

    const error = await new Sparkle("spk_test_key", { fetch }).me.get().catch((e: unknown) => e);

    expect(error).toMatchObject({ status: 0, code: "response.redirect", isRetryable: false });
    expect(sent).toHaveLength(1);
  });
});

describe("evaluate", () => {
  const evaluation = { fires: [], near_misses: [], stats: { turns: 1, fires: 0, ms: 30 } };
  const draft = { definition: { name: "pricing_objection", when: "x" }, conversation_id: "cnv_1" };

  it("waits 100 seconds by default, past a shorter client timeout", async () => {
    const { fetch } = mockFetch(json(200, evaluation));
    // Answers after 30 ms unless the attempt's timeout aborts it first.
    const slow = (url: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        setTimeout(() => resolve(fetch(url, init)), 30);
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const sparkle = new Sparkle("spk_test_key", { fetch: slow, timeoutMs: 5, maxRetries: 0 });

    const result = await sparkle.moments.evaluate("cmo_1", { conversation_id: "cnv_1" });

    expect(result.stats.ms).toBe(30);
  });

  it("never retries a timeout, whose run may still be going, but retries a 5xx", async () => {
    let attempts = 0;
    const counted = (url: string, init: RequestInit) => {
      attempts++;
      return hang(url, init);
    };
    const timingOut = new Sparkle("spk_test_key", { fetch: counted });
    const { fetch, sent } = mockFetch(unavailable(), json(200, evaluation));
    const failingOver = new Sparkle("spk_test_key", { fetch });

    const error = await timingOut.moments
      .evaluate(draft, { timeoutMs: 5 })
      .catch((e: unknown) => e);
    await failingOver.moments.evaluate(draft);

    expect(error).toMatchObject({ code: "network.timeout" });
    expect(attempts).toBe(1);
    expect(sent).toHaveLength(2);
  });
});

describe("pagination", () => {
  it("walks every page with for await, sending each page's end cursor", async () => {
    const { fetch, sent } = mockFetch(page(["cnv_1", "cnv_2"], "c2"), page(["cnv_3"], null));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const ids: string[] = [];
    for await (const item of sparkle.conversations.list({ limit: 2 })) {
      ids.push(item.id);
    }

    expect(ids).toEqual(["cnv_1", "cnv_2", "cnv_3"]);
    expect(sent.map((r) => new URL(r.url).search)).toEqual(["?limit=2", "?limit=2&cursor=c2"]);
  });

  it("awaits to the first page and pages by hand", async () => {
    const { fetch, sent } = mockFetch(page(["whs_1"], "c1"), page(["whs_2"], null));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const first = await sparkle.webhooks.list();
    expect(first.items.map((w) => w.id)).toEqual(["whs_1"]);
    expect(first.hasNextPage()).toBe(true);

    const second = await first.nextPage();
    expect(second.items.map((w) => w.id)).toEqual(["whs_2"]);
    expect(second.hasNextPage()).toBe(false);
    expect(sent[1]?.url).toBe("https://api.sparkle.ai/public/v1/webhooks?cursor=c1");
  });
});

describe("the API key", () => {
  const saved = process.env["SPARKLE_API_KEY"];
  afterEach(() => {
    if (saved === undefined) delete process.env["SPARKLE_API_KEY"];
    else process.env["SPARKLE_API_KEY"] = saved;
  });

  it("comes from SPARKLE_API_KEY when not passed", async () => {
    process.env["SPARKLE_API_KEY"] = "spk_test_from_env";
    const { fetch, sent } = mockFetch(json(200, conversation));

    await new Sparkle(undefined, { fetch }).conversations.get("cnv_1");

    expect(sent[0]?.headers.get("X-API-Key")).toBe("spk_test_from_env");
  });

  it("is required", () => {
    delete process.env["SPARKLE_API_KEY"];

    expect(() => new Sparkle()).toThrow(/SPARKLE_API_KEY/);
  });
});

describe("the organization", () => {
  it("is sent on calls, streams and relays, and left out when absent or empty", async () => {
    expect(await organizationsWith("org_1")).toEqual(["org_1", "org_1", "org_1"]);
    expect(await organizationsWith(undefined)).toEqual([null, null, null]);
    expect(await organizationsWith("")).toEqual([null, null, null]);
  });
});

describe("the base URL", () => {
  const saved = process.env["SPARKLE_BASE_URL"];
  afterEach(() => {
    if (saved === undefined) delete process.env["SPARKLE_BASE_URL"];
    else process.env["SPARKLE_BASE_URL"] = saved;
  });

  it("is the option, then SPARKLE_BASE_URL, then the default, skipping empty ones", async () => {
    process.env["SPARKLE_BASE_URL"] = "http://env.test/public/v1";
    expect(await urlWith("http://option.test/public/v1/")).toBe("http://option.test/public/v1/me");
    expect(await urlWith("")).toBe("http://env.test/public/v1/me");

    process.env["SPARKLE_BASE_URL"] = "";
    expect(await urlWith(undefined)).toBe("https://api.sparkle.ai/public/v1/me");
  });

  it("is the default where reading the environment throws, as in Deno without permission", async () => {
    const env = process.env;
    process.env = new Proxy(env, {
      get() {
        throw new Error("NotCapable");
      },
    });
    try {
      expect(await urlWith(undefined)).toBe("https://api.sparkle.ai/public/v1/me");
    } finally {
      process.env = env;
    }
  });
});
