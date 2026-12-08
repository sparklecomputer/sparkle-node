// Names for the generated API types, plus the narrowings the spec can't express, each with its
// reason. Never a hand-written API shape. Each is taken from the operation that uses it rather than
// from its schema's name, which follows the server's package names and changes with them.
import type { BodyOf, ItemOf, QueryOf, ResponseOf } from "./core.js";
import type { paths, webhooks } from "./v1.gen.js";

export type Conversation = ResponseOf<"/conversations/{id}", "get">;
export type CreateConversationParams = BodyOf<"/conversations", "post">;
export type ImportConversationParams = BodyOf<"/conversations/import", "post">;
/** One turn under the turn contract: sending the same `id` again replaces it. */
export type TurnInput = BodyOf<"/conversations/{id}/turns", "post">["turns"][number];
export type Turn = ItemOf<"/conversations/{id}/turns">;
export type Moment = ItemOf<"/conversations/{id}/moments">;
export type CustomMoment = ResponseOf<"/moments/{id}", "get">;
export type CreateCustomMomentParams = BodyOf<"/moments", "post">;
export type UpdateCustomMomentParams = BodyOf<"/moments/{id}", "put">;
export type EvaluateCustomMomentParams = BodyOf<"/moments/{id}/evaluate", "post">;
export type EvaluateCustomMomentDraftParams = BodyOf<"/moments/evaluate", "post">;
export type CustomMomentEvaluation = ResponseOf<"/moments/{id}/evaluate", "post">;
export type CustomMomentVersions = ResponseOf<"/moments/{id}/versions", "get">;
export type CustomMomentVersion = CustomMomentVersions["versions"][number];
export type ListCustomMomentVersionsParams = QueryOf<"/moments/{id}/versions", "get">;
/** A moment a custom moment detected, with its conversation's title. */
export type CustomMomentFire = ItemOf<"/moments/{id}/fires">;
export type ListCustomMomentFiresParams = QueryOf<"/moments/{id}/fires", "get">;
export type CustomMomentTemplate = ResponseOf<"/moments/templates", "get">[number];
export type MomentPackList = ResponseOf<"/moments/packs", "get">;
/** Ready-made custom moments for one kind of call, enabled together. */
export type MomentPack = MomentPackList["packs"][number];
export type EnabledMomentPack = ResponseOf<"/moments/packs/{name}/enable", "post">;
export type WebhookSubscription = ResponseOf<"/webhooks/{id}", "get">;
export type CreateWebhookParams = BodyOf<"/webhooks", "post">;
export type UpdateWebhookParams = BodyOf<"/webhooks/{id}", "put">;
export type WebhookCreated = ResponseOf<"/webhooks", "post">;
export type RotateWebhookSecretParams = BodyOf<"/webhooks/{id}/rotate-secret", "post">;
export type RotatedWebhookSecret = ResponseOf<"/webhooks/{id}/rotate-secret", "post">;
export type WebhookDelivery = ItemOf<"/webhooks/{id}/deliveries">;
export type ReplayedSkippedDeliveries = ResponseOf<
  "/webhooks/{id}/deliveries/replay-skipped",
  "post"
>;
export type WebhookTestResult = ResponseOf<"/webhooks/{id}/test", "post">;
/** Where the organization's moments go: an http destination, or a webhook as `kind` says. */
export type Destination = ResponseOf<"/destinations/{id}", "get">;
export type CreateDestinationParams = BodyOf<"/destinations", "post">;
export type UpdateDestinationParams = BodyOf<"/destinations/{id}", "put">;
/** A delivery to an http destination; `body` is the JSON it was sent. */
export type DestinationDelivery = ItemOf<"/destinations/{id}/deliveries">;
export type DestinationTestResult = ResponseOf<"/destinations/{id}/test", "post">;
/** A delivery of one of a conversation's events, with the host of the URL it went to. */
export type ConversationDelivery = ItemOf<"/conversations/{id}/deliveries">;
export type SendBotParams = BodyOf<"/conversations/{id}/bot", "post">;
export type ConversationBot = ResponseOf<"/conversations/{id}/bot", "post">;
export type Connection = ResponseOf<"/connections/{id}", "get">;
export type CreateConnectionParams = BodyOf<"/connections", "post">;
export type UpdateConnectionParams = BodyOf<"/connections/{id}", "patch">;
export type ConnectionEventList = ResponseOf<"/connections/{id}/events", "get">;
export type ConnectionEvent = ConnectionEventList["items"][number];
export type ConnectionPayloadList = ResponseOf<"/connections/{id}/payloads", "get">;
export type ConnectionPayload = ConnectionPayloadList["items"][number];
/** What came of a test call or a payload run again. */
export type ConnectionTestResult = ResponseOf<"/connections/{id}/test", "post">;
/** The credential a request used, with the company and organization it acts in. */
export type AuthenticatedPrincipal = ResponseOf<"/me", "get">;
export type Organization = ItemOf<"/organizations">;
export type PlanOverview = ResponseOf<"/plan", "get">;
export type PageInfo = ResponseOf<"/conversations", "get">["page_info"];

// The server always sets `conversation`: the spec marks it nullable only because the Go response
// holds it as a pointer.
export type CreatedConversation = Omit<ResponseOf<"/conversations", "post">, "conversation"> & {
  conversation: Conversation;
};
export type ImportedConversation = Omit<
  ResponseOf<"/conversations/import", "post">,
  "conversation"
> & { conversation: Conversation };

/** `encoding` may be left out: `linear16` is the only one, and the SDK sends it. */
export type CreateAudioSessionParams = Omit<
  BodyOf<"/conversations/{id}/audio-sessions", "post">,
  "encoding"
> & { encoding?: "linear16" };
// The spec marks `url` and `token` optional only because they are withheld from Sparkle staff; an
// API key's call always gets them.
export type AudioSession = Omit<
  ResponseOf<"/conversations/{id}/audio-sessions", "post">,
  "url" | "token"
> & { url: string; token: string };

// `receiver_url` is optional in the spec for the same reason as the audio session's `url`.
export type CreatedConnection = Omit<ResponseOf<"/connections", "post">, "receiver_url"> & {
  receiver_url: string;
};

// A type alias, not an interface, so it passes where a listing's query is any string-keyed object.
export type ListParams = {
  /** Items per page, up to 100; 10 when absent. */
  limit?: number;
  /** Start after this cursor, a page's `page_info.end_cursor`. */
  cursor?: string;
};

type EventBody<K extends keyof webhooks> =
  webhooks[K]["post"]["requestBody"]["content"]["application/json"];

/**
 * What `moment.detected` carries: the moment, and in `conversation` its conversation's title, metadata
 * and `url`, which opens it in Sparkle for people signed in to your organization. `conversation` comes in webhooks and on the organization's stream (`events.stream`). It is
 * absent on a conversation's own stream (`conversations.stream` and `relay`), which a web page may read.
 */
export type DetectedMoment = EventBody<"moment.detected">["data"];

/**
 * An event, as a webhook body and as a stream event's data, discriminated on `type`. Each schema
 * types `type` as every event type, so the union is keyed by the spec's webhook names instead.
 *
 * A conversation's own stream leaves your metadata out: `moment.detected` has no `data.conversation`
 * there, and the conversation in `conversation.ended` has an empty `metadata`.
 */
export type SparkleEvent = {
  [K in keyof webhooks]: Omit<EventBody<K>, "type"> & { type: K };
}[keyof webhooks];

/**
 * Comes only on the organization's stream, when events before the next one were missed and are no
 * longer held. It has a `type` and nothing else.
 */
export type StreamResetEvent = Extract<
  paths["/events/stream"]["get"]["responses"][200]["content"]["text/event-stream"][number],
  { event: "stream.reset" }
>["data"];
/** What the organization's stream yields. */
export type OrganizationEvent = SparkleEvent | StreamResetEvent;

export type SparkleEventType = SparkleEvent["type"];
export type ConversationSummary = EventBody<"conversation.ended">["data"]["summary"];
