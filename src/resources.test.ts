/// <reference types="bun-types" />
import { describe, expect, it } from "bun:test";
import { Sparkle, type TurnInput } from "./index.js";
import { json, mockFetch } from "./test/mock-fetch.js";

const spec = new URL("../openapi.yaml", import.meta.url);

interface Operation {
  operationId: string;
  parameters?: { name: string; required?: boolean }[];
}

const turns: TurnInput[] = [
  { id: "t_1", final: true, speaker: "dana", channel: "mic", start: 0, end: 1, text: "Hello." },
];

// Every operation of the spec, by the SDK call that makes it. An operation added to the API fails the
// test below until it has a line here. Each path parameter is 1.
const calls: Record<string, (sparkle: Sparkle) => unknown> = {
  listConnections: (s) => s.connections.list(),
  createConnection: (s) =>
    s.connections.create({ vendor: "recall", name: "Sales calls", environment: "test" }),
  getConnection: (s) => s.connections.get("1"),
  updateConnection: (s) => s.connections.update("1", { status: "disabled" }),
  deleteConnection: (s) => s.connections.delete("1"),
  rotateConnectionURL: (s) => s.connections.rotateUrl("1"),
  testConnection: (s) => s.connections.test("1"),
  listConnectionEvents: (s) => s.connections.events.list("1"),
  listConnectionPayloads: (s) => s.connections.payloads.list("1"),
  rerunConnectionPayload: (s) => s.connections.payloads.rerun("1", "1"),
  listConversations: (s) => s.conversations.list(),
  createConversation: (s) => s.conversations.create({}),
  importConversation: (s) => s.conversations.import({ turns }),
  getConversation: (s) => s.conversations.get("1"),
  deleteConversation: (s) => s.conversations.delete("1"),
  endConversation: (s) => s.conversations.end("1"),
  sendConversationBot: (s) =>
    s.conversations.sendBot("1", { meeting_url: "https://meet.google.com/abc-defg-hij" }),
  createAudioSession: (s) =>
    s.conversations.audio.createSession("1", { source: "local", sample_rate: 48000 }),
  listConversationDeliveries: (s) => s.conversations.deliveries.list("1"),
  listConversationMoments: (s) => s.conversations.moments.list("1"),
  openConversationStream: (s) => s.conversations.stream("1")[Symbol.asyncIterator]().next(),
  listConversationTurns: (s) => s.conversations.turns.list("1"),
  addConversationTurns: (s) => s.conversations.turns.send("1", turns),
  listDestinations: (s) => s.destinations.list(),
  createDestination: (s) =>
    s.destinations.create({ url: "https://example.com/moments", moment_kinds: ["decision"] }),
  getDestination: (s) => s.destinations.get("1"),
  updateDestination: (s) => s.destinations.update("1", { is_active: true }),
  deleteDestination: (s) => s.destinations.delete("1"),
  testDestination: (s) => s.destinations.test("1"),
  listDestinationDeliveries: (s) => s.destinations.deliveries.list("1"),
  replayDestinationDelivery: (s) => s.destinations.deliveries.replay("1", "1"),
  replaySkippedDestinationDeliveries: (s) => s.destinations.deliveries.replaySkipped("1"),
  openEventStream: (s) => s.events.stream()[Symbol.asyncIterator]().next(),
  getMe: (s) => s.me.get(),
  listOrganizations: (s) => s.organizations.list(),
  getPlan: (s) => s.plan.get(),
  listCustomMoments: (s) => s.moments.list(),
  createCustomMoment: (s) => s.moments.create({ name: "deadline", when: "A deadline is set." }),
  getCustomMoment: (s) => s.moments.get("1"),
  updateCustomMoment: (s) => s.moments.update("1", { status: "live" }),
  deleteCustomMoment: (s) => s.moments.delete("1"),
  evaluateCustomMomentDraft: (s) =>
    s.moments.evaluate({ definition: { name: "deadline", when: "A deadline is set." } }),
  evaluateCustomMoment: (s) => s.moments.evaluate("1", {}),
  listCustomMomentFires: (s) => s.moments.fires.list("1"),
  listCustomMomentVersions: (s) => s.moments.versions.list("1"),
  shadowCustomMomentVersion: (s) => s.moments.versions.shadow("1", 1),
  stopCustomMomentShadow: (s) => s.moments.versions.stopShadow("1", 1),
  promoteCustomMomentVersion: (s) => s.moments.versions.promote("1", 1),
  listCustomMomentTemplates: (s) => s.moments.templates.list(),
  enableCustomMomentTemplate: (s) => s.moments.templates.enable("1"),
  listMomentPacks: (s) => s.moments.packs.list(),
  enableMomentPack: (s) => s.moments.packs.enable("1"),
  listWebhookSubscriptions: (s) => s.webhooks.list(),
  createWebhookSubscription: (s) =>
    s.webhooks.create({ url: "https://example.com/hooks/sparkle", events: ["*"] }),
  getWebhookSubscription: (s) => s.webhooks.get("1"),
  updateWebhookSubscription: (s) => s.webhooks.update("1", { is_active: true }),
  deleteWebhookSubscription: (s) => s.webhooks.delete("1"),
  rotateWebhookSecret: (s) => s.webhooks.rotateSecret("1"),
  testWebhookSubscription: (s) => s.webhooks.test("1"),
  listWebhookDeliveries: (s) => s.webhooks.deliveries.list("1"),
  replayWebhookDelivery: (s) => s.webhooks.deliveries.replay("1", "1"),
  replaySkippedWebhookDeliveries: (s) => s.webhooks.deliveries.replaySkipped("1"),
};

describe("the public API spec", () => {
  it("has an SDK method for every operation, sending its method, path and idempotency key", async () => {
    const { paths } = Bun.YAML.parse(await Bun.file(spec).text()) as {
      paths: Record<string, Record<string, Operation>>;
    };
    const expected: Record<string, unknown> = {};
    for (const [path, operations] of Object.entries(paths)) {
      for (const [method, { operationId, parameters = [] }] of Object.entries(operations)) {
        expected[operationId] = {
          request: `${method.toUpperCase()} /public/v1${path.replace(/\{\w+\}/g, "1")}`,
          idempotent: parameters.some((p) => p.name === "Idempotency-Key" && p.required),
        };
      }
    }

    const actual: Record<string, unknown> = {};
    for (const [operationId, call] of Object.entries(calls)) {
      // A refusal ends every call after one request, the stream's included.
      const { fetch, sent } = mockFetch(json(400, {}));
      await Promise.resolve(call(new Sparkle("spk_test_key", { fetch }))).catch(() => undefined);
      actual[operationId] = {
        request: `${sent[0]?.method} ${new URL(sent[0]?.url ?? "").pathname}`,
        idempotent: sent[0]?.headers.has("Idempotency-Key"),
      };
    }

    expect(actual).toEqual(expected);
  });
});
