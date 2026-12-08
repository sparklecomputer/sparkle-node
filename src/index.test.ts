/// <reference types="bun-types" />
import { describe, expect, it } from "bun:test";
import { Sparkle, SparkleError, type TurnInput } from "./index.js";
import { json, mockFetch } from "./test/mock-fetch.js";

/** A listing page's page_info, with a next page when `next` is a cursor. */
function pageInfo(next: string | null) {
  return {
    end_cursor: next,
    start_cursor: null,
    has_next_page: next !== null,
    has_previous_page: false,
  };
}

const conversation = {
  id: "cnv_1",
  tenant_id: "ten_1",
  organization_id: "org_1",
  environment: "test",
  status: "live",
  title: "Weekly sync",
  metadata: {},
  moment_types: [],
  moments_count: 0,
  started_at: "2026-12-03T15:00:00Z",
  created_at: "2026-12-03T15:00:00Z",
  updated_at: "2026-12-03T15:00:00Z",
};

const moment = {
  id: "mom_1",
  object: "moment" as const,
  conversation_id: "cnv_1",
  kind: "request.do",
  title: null,
  text: "Can you send the summary to the board by Friday?",
  speaker: { key: "dana", name: "Dana" },
  at: 24,
  confidence: 0.9,
  turn_ids: ["t_1"],
  settled_ms: 0,
  classifier: "fake",
  definition: null,
  created_at: "2026-12-03T15:00:24Z",
};

const accepted = () => new Response(null, { status: 202 });

function turn(i: number): TurnInput {
  return {
    id: `t_${i}`,
    final: true,
    speaker: "dana",
    name: "Dana",
    channel: "remote",
    start: i,
    end: i + 1,
    text: "Can you send the summary to the board by Friday?",
  };
}

describe("a conversation round trip", () => {
  it("creates a conversation, sends turns and lists its moments", async () => {
    const { fetch, sent } = mockFetch(
      json(201, { conversation, receivers: [] }),
      accepted(),
      json(200, {
        items: [moment],
        page_info: {
          start_cursor: null,
          end_cursor: null,
          has_next_page: false,
          has_previous_page: false,
        },
      })
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const { conversation: created } = await sparkle.conversations.create({
      title: "Weekly sync",
      moment_types: ["request.do", "decision"],
    });
    await sparkle.conversations.turns.send(created.id, [turn(1)]);
    const moments = await Array.fromAsync(sparkle.conversations.moments.list(created.id));

    expect(moments).toEqual([moment]);
    expect(sent.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "POST /public/v1/conversations",
      "POST /public/v1/conversations/cnv_1/turns",
      "GET /public/v1/conversations/cnv_1/moments",
    ]);
    expect(sent[0]?.body).toEqual({
      title: "Weekly sync",
      moment_types: ["request.do", "decision"],
    });
    expect(sent[0]?.headers.get("Content-Type")).toBe("application/json");
    expect(sent[1]?.body).toEqual({ turns: [turn(1)] });
  });

  it("sends turns in batches of 500, in order, each with its own key", async () => {
    const { fetch, sent } = mockFetch(accepted(), accepted(), accepted());
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const turns = Array.from({ length: 1001 }, (_, i) => turn(i));
    await sparkle.conversations.turns.send("cnv_1", turns, { idempotencyKey: "batch" });

    const bodies = sent.map((r) => (r.body as { turns: TurnInput[] }).turns);
    expect(bodies.map((b) => b.length)).toEqual([500, 500, 1]);
    expect(bodies[1]?.[0]?.id).toBe("t_500");
    expect(sent.map((r) => r.headers.get("Idempotency-Key"))).toEqual([
      "batch",
      "batch:1",
      "batch:2",
    ]);
  });
});

describe("audio sessions", () => {
  it("mints one with a fresh idempotency key each time, linear16 by default", async () => {
    const session = {
      url: "wss://api.sparkle.ai/public/v1/conversations/cnv_1/audio?token=tok",
      token: "tok",
      expires_at: "2026-12-03T15:01:00Z",
    };
    const { fetch, sent } = mockFetch(json(201, session), json(201, session));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const minted = await sparkle.conversations.audio.createSession("cnv_1", {
      source: "local",
      sample_rate: 48000,
    });
    await sparkle.conversations.audio.createSession("cnv_1", {
      source: "remote",
      sample_rate: 16000,
      language: "pt-BR",
    });

    expect(minted.url).toBe(session.url);
    expect(`${sent[0]?.method} ${new URL(sent[0]?.url ?? "").pathname}`).toBe(
      "POST /public/v1/conversations/cnv_1/audio-sessions"
    );
    expect(sent.map((r) => r.body)).toEqual([
      { encoding: "linear16", source: "local", sample_rate: 48000 },
      { encoding: "linear16", source: "remote", sample_rate: 16000, language: "pt-BR" },
    ]);
    const keys = sent.map((r) => r.headers.get("Idempotency-Key"));
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).not.toBe(keys[0]);
  });

  it("rejects at once, without retrying, when the deployment transcribes no audio", async () => {
    const { fetch, sent } = mockFetch(
      json(
        503,
        {
          status: 503,
          code: "audio.not_configured",
          detail: "audio transcription isn't configured",
        },
        { "Retry-After": "0" }
      )
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const error = await sparkle.conversations.audio
      .createSession("cnv_1", { source: "local", sample_rate: 48000 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SparkleError);
    expect(error).toMatchObject({ status: 503, code: "audio.not_configured", isRetryable: false });
    expect(sent).toHaveLength(1);
  });
});

describe("custom moment versions and evaluation", () => {
  const customMoment = { id: "mdef_1", name: "pricing_objection", version: 2, status: "live" };
  const evaluation = { hits: null, fires: [], suggestion: null };

  it("lists a custom moment's versions, counted since a time", async () => {
    const versions = { comparison: null, versions: [{ version: 2, status: "shadow" }] };
    const { fetch, sent } = mockFetch(json(200, versions));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const listed = await sparkle.moments.versions.list("mdef_1", { since: "2026-12-01T00:00:00Z" });

    expect(listed).toEqual(versions as unknown as typeof listed);
    expect(sent[0]?.method).toBe("GET");
    expect(sent[0]?.url).toBe(
      "https://api.sparkle.ai/public/v1/moments/mdef_1/versions?since=2026-12-01T00%3A00%3A00Z"
    );
  });

  it("runs a version in shadow", async () => {
    const { fetch, sent } = mockFetch(json(200, customMoment));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const shadowed = await sparkle.moments.versions.shadow("mdef_1", 2);

    expect(shadowed.id).toBe("mdef_1");
    expect(`${sent[0]?.method} ${sent[0]?.url}`).toBe(
      "POST https://api.sparkle.ai/public/v1/moments/mdef_1/versions/2/shadow"
    );
    expect(sent[0]?.headers.has("Idempotency-Key")).toBe(true);
  });

  it("lists where a custom moment fired, keeping its filters on every page", async () => {
    const fire = { moment_id: "mom_1", conversation_id: "cnv_1", turn_ids: ["t_3"], version: 2 };
    const { fetch, sent } = mockFetch(
      json(200, { items: [fire], page_info: pageInfo("c2") }),
      json(200, { items: [{ ...fire, moment_id: "mom_2" }], page_info: pageInfo(null) })
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const ids: string[] = [];
    for await (const item of sparkle.moments.fires.list("mdef_1", {
      since: "2026-12-01T00:00:00Z",
      include_shadow: true,
      limit: 1,
    })) {
      ids.push(item.moment_id);
    }

    expect(ids).toEqual(["mom_1", "mom_2"]);
    expect(sent.map((r) => r.url)).toEqual([
      "https://api.sparkle.ai/public/v1/moments/mdef_1/fires?since=2026-12-01T00%3A00%3A00Z&include_shadow=true&limit=1",
      "https://api.sparkle.ai/public/v1/moments/mdef_1/fires?since=2026-12-01T00%3A00%3A00Z&include_shadow=true&limit=1&cursor=c2",
    ]);
  });

  it("stops a shadow, with no idempotency key and no body", async () => {
    const { fetch, sent } = mockFetch(new Response(null, { status: 204 }));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    await sparkle.moments.versions.stopShadow("mdef_1", 2);

    expect(`${sent[0]?.method} ${sent[0]?.url}`).toBe(
      "DELETE https://api.sparkle.ai/public/v1/moments/mdef_1/versions/2/shadow"
    );
    expect(sent[0]?.headers.has("Idempotency-Key")).toBe(false);
  });

  it("promotes a version", async () => {
    const { fetch, sent } = mockFetch(json(200, customMoment));
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const promoted = await sparkle.moments.versions.promote("mdef_1", 2, { idempotencyKey: "p2" });

    expect(promoted.version).toBe(2);
    expect(`${sent[0]?.method} ${sent[0]?.url}`).toBe(
      "POST https://api.sparkle.ai/public/v1/moments/mdef_1/versions/2/promote"
    );
    expect(sent[0]?.headers.get("Idempotency-Key")).toBe("p2");
  });

  it("evaluates an unsaved definition, and a saved custom moment by id", async () => {
    const { fetch, sent } = mockFetch(json(200, evaluation), json(200, evaluation));
    const sparkle = new Sparkle("spk_test_key", { fetch });
    const turns = [turn(1)];

    await sparkle.moments.evaluate({
      definition: { name: "pricing_objection", when: "The customer pushes back on price." },
      turns,
      expected: ["t_1"],
    });
    await sparkle.moments.evaluate("mdef_1", { turns, version: 1 });

    expect(sent.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "POST /public/v1/moments/evaluate",
      "POST /public/v1/moments/mdef_1/evaluate",
    ]);
    expect(sent[0]?.body).toEqual({
      definition: { name: "pricing_objection", when: "The customer pushes back on price." },
      turns,
      expected: ["t_1"],
    });
    expect(sent[1]?.body).toEqual({ turns, version: 1 });
  });
});

describe("a webhook's moment kinds", () => {
  it("chooses them, and sends an empty list to go back to every moment", async () => {
    const webhook = { id: "whs_1", moment_kinds: ["decision"] };
    const { fetch, sent } = mockFetch(
      json(201, { webhook, secret: "whsec_1" }),
      json(200, { ...webhook, moment_kinds: [] })
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });

    const created = await sparkle.webhooks.create({
      url: "https://example.com/hooks/sparkle",
      events: ["moment.detected"],
      moment_kinds: ["decision"],
    });
    const updated = await sparkle.webhooks.update("whs_1", { moment_kinds: [] });

    expect([created.webhook.moment_kinds, updated.moment_kinds]).toEqual([["decision"], []]);
    expect(sent[0]?.body).toMatchObject({ moment_kinds: ["decision"] });
    expect(sent[1]?.body).toEqual({ moment_kinds: [] });
  });
});

describe("webhook secret rotation", () => {
  it("rotates with the overlap it is given, under an idempotency key, and returns the new secret", async () => {
    const { fetch, sent } = mockFetch(json(200, { secret: "whsec_new" }));
    const sparkle = new Sparkle("spk_live_key", { fetch });

    const rotated = await sparkle.webhooks.rotateSecret("whs_1", { expires_in: 0 });

    expect(rotated.secret).toBe("whsec_new");
    expect(`${sent[0]?.method} ${sent[0]?.url}`).toBe(
      "POST https://api.sparkle.ai/public/v1/webhooks/whs_1/rotate-secret"
    );
    expect(sent[0]?.body).toEqual({ expires_in: 0 });
    expect(sent[0]?.headers.has("Idempotency-Key")).toBe(true);
  });
});

describe("replaying skipped webhook deliveries", () => {
  it("posts one batch, each call under its own idempotency key, and returns what is left", async () => {
    const { fetch, sent } = mockFetch(
      json(202, { replayed: 500, has_more: true }),
      json(202, { replayed: 3, has_more: false })
    );
    const sparkle = new Sparkle("spk_live_key", { fetch });

    const first = await sparkle.webhooks.deliveries.replaySkipped("whs_1");
    const second = await sparkle.webhooks.deliveries.replaySkipped("whs_1");

    expect([first.replayed, first.has_more]).toEqual([500, true]);
    expect([second.replayed, second.has_more]).toEqual([3, false]);
    expect(`${sent[0]?.method} ${sent[0]?.url}`).toBe(
      "POST https://api.sparkle.ai/public/v1/webhooks/whs_1/deliveries/replay-skipped"
    );
    const keys = sent.map((r) => r.headers.get("Idempotency-Key"));
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).not.toBe(keys[1]);
  });
});

describe("destinations", () => {
  it("creates one with its body as written, and walks every page of the list", async () => {
    const slack = {
      id: "whs_1",
      kind: "http",
      preset: "slack",
      url: "https://hooks.slack.com/••••",
    };
    const { fetch, sent } = mockFetch(
      json(201, slack),
      json(200, { items: [slack], page_info: pageInfo("c2") }),
      json(200, { items: [{ id: "whs_2", kind: "webhook" }], page_info: pageInfo(null) })
    );
    const sparkle = new Sparkle("spk_test_key", { fetch });
    const params = {
      preset: "slack" as const,
      url: "https://hooks.slack.com/services/T000/B000/XXXX",
      moment_kinds: ["decision"],
      body: '{"text": "{{moment.title}} ({{conversation.metadata.lead_id}})"}',
    };

    const created = await sparkle.destinations.create(params);
    const listed = await Array.fromAsync(sparkle.destinations.list({ limit: 1 }));

    expect(created.url).toBe(slack.url);
    expect(sent[0]?.body).toEqual(params);
    expect(listed.map((d) => [d.id, d.kind])).toEqual([
      ["whs_1", "http"],
      ["whs_2", "webhook"],
    ]);
    expect(sent[2]?.url).toBe("https://api.sparkle.ai/public/v1/destinations?limit=1&cursor=c2");
  });
});
