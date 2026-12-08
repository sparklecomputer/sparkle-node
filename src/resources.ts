// The API's resources, one class per path prefix, each method one operation of the spec.
import type { HttpClient, PagePromise, RequestOptions } from "./core.js";
import { EventStream, type EventStreamOptions, type StreamOptions } from "./stream.js";
import type {
  AudioSession,
  AuthenticatedPrincipal,
  Connection,
  ConnectionEventList,
  ConnectionPayloadList,
  ConnectionTestResult,
  Conversation,
  ConversationBot,
  ConversationDelivery,
  CreateAudioSessionParams,
  CreateConnectionParams,
  CreateConversationParams,
  CreateCustomMomentParams,
  CreateDestinationParams,
  CreatedConnection,
  CreatedConversation,
  CreateWebhookParams,
  CustomMoment,
  CustomMomentEvaluation,
  CustomMomentFire,
  CustomMomentTemplate,
  CustomMomentVersions,
  Destination,
  DestinationDelivery,
  DestinationTestResult,
  EnabledMomentPack,
  EvaluateCustomMomentDraftParams,
  EvaluateCustomMomentParams,
  ImportConversationParams,
  ImportedConversation,
  ListCustomMomentFiresParams,
  ListCustomMomentVersionsParams,
  ListParams,
  Moment,
  MomentPackList,
  Organization,
  OrganizationEvent,
  PlanOverview,
  ReplayedSkippedDeliveries,
  RotatedWebhookSecret,
  RotateWebhookSecretParams,
  SendBotParams,
  Turn,
  TurnInput,
  UpdateConnectionParams,
  UpdateCustomMomentParams,
  UpdateDestinationParams,
  UpdateWebhookParams,
  WebhookCreated,
  WebhookDelivery,
  WebhookSubscription,
  WebhookTestResult,
} from "./types.js";

// The API's cap on one request's turns.
const TURNS_PER_REQUEST = 500;

// Above the 90 seconds the API gives one evaluation.
const EVALUATE_TIMEOUT_MS = 100_000;

export class Conversations {
  readonly turns: ConversationTurns;
  readonly moments: ConversationMoments;
  readonly audio: ConversationAudio;
  readonly deliveries: ConversationDeliveries;
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
    this.turns = new ConversationTurns(client);
    this.moments = new ConversationMoments(client);
    this.audio = new ConversationAudio(client);
    this.deliveries = new ConversationDeliveries(client);
  }

  /**
   * Starts a live conversation. Each vendor in `receivers` gets a receiver path, and a
   * `webhook_url` its signing secret, both shown only in this response.
   */
  create(params: CreateConversationParams, options?: RequestOptions): Promise<CreatedConversation> {
    return this.#client.request("post", "/conversations", {
      body: params,
      options,
    }) as Promise<CreatedConversation>;
  }

  /**
   * Creates a conversation from a whole transcript, run through the same gate as a live one. It
   * answers at once, processing; the moments arrive on the stream and the webhooks.
   */
  import(
    params: ImportConversationParams,
    options?: RequestOptions
  ): Promise<ImportedConversation> {
    return this.#client.request("post", "/conversations/import", {
      body: params,
      options,
    }) as Promise<ImportedConversation>;
  }

  get(id: string, options?: RequestOptions): Promise<Conversation> {
    return this.#client.request("get", "/conversations/{id}", { path: { id }, options });
  }

  /** Newest first. */
  list(params?: ListParams, options?: RequestOptions): PagePromise<Conversation> {
    return this.#client.list("/conversations", undefined, params, options);
  }

  /** Stops taking turns; the pending moments still arrive within seconds. */
  end(id: string, options?: RequestOptions): Promise<Conversation> {
    return this.#client.request("post", "/conversations/{id}/end", { path: { id }, options });
  }

  /** Erases the conversation with its turns, moments and the webhook deliveries carrying them. */
  delete(id: string, options?: RequestOptions): Promise<void> {
    return this.#client.request("delete", "/conversations/{id}", { path: { id }, options });
  }

  /**
   * Follows the conversation's events as they happen, those already let go first, ending after
   * `conversation.ended`:
   *
   * ```ts
   * for await (const event of sparkle.conversations.stream(id)) {
   *   if (event.type === "moment.detected") console.log(event.data.kind, event.data.text);
   * }
   * ```
   *
   * It leaves your metadata out, since a web page may read it through `relay`: `moment.detected` has no
   * `data.conversation`, and the conversation in `conversation.ended` has an empty `metadata`.
   */
  stream(id: string, options: StreamOptions = {}): EventStream {
    return new EventStream(
      (lastEventId, signal) =>
        this.#client.openStream(
          "/conversations/{id}/stream",
          { path: { id } },
          lastEventId,
          signal
        ),
      options
    );
  }

  /**
   * Answers a browser's `EventSource` with the conversation's stream, so the API key stays on your
   * server. Check that the user may read the conversation first:
   *
   * ```ts
   * export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
   *   return sparkle.conversations.relay((await params).id, request);
   * }
   * ```
   *
   * The API's bytes pass through as they arrive, heartbeats and event ids included, starting after
   * the request's `Last-Event-ID`. A refusal passes through with its status and body. It makes one
   * attempt, and rejects with a SparkleError on a redirect or no response. The API connection
   * closes when the request's signal aborts or the response's body is cancelled.
   */
  async relay(id: string, request: Request): Promise<Response> {
    const upstream = await this.#client.fetchStream(
      "/conversations/{id}/stream",
      { path: { id } },
      request.headers.get("Last-Event-ID") ?? undefined,
      request.signal
    );
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("Content-Type") ?? "text/plain",
        // Compressing or buffering the response, as Next.js and nginx do, holds events back.
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  }

  /**
   * Sends a bot to the Zoom, Google Meet or Microsoft Teams meeting at `meeting_url`. Once someone
   * admits it, what is said reaches the conversation as turns, and the conversation ends when the
   * bot leaves. The conversation must be live and have had no bot. Getting consent to record is up
   * to you.
   */
  sendBot(id: string, params: SendBotParams, options?: RequestOptions): Promise<ConversationBot> {
    return this.#client.request("post", "/conversations/{id}/bot", {
      path: { id },
      body: params,
      options,
    });
  }
}

export class ConversationTurns {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /**
   * Sends turns under the turn contract, in requests of up to 500, one after another. A turn sent
   * again under the same `id` replaces it, so sending a batch twice is safe. With an
   * `idempotencyKey`, requests after the first send it suffixed with `:1`, `:2` and so on.
   */
  async send(id: string, turns: TurnInput[], options: RequestOptions = {}): Promise<void> {
    for (let start = 0; start < turns.length; start += TURNS_PER_REQUEST) {
      const batch = start / TURNS_PER_REQUEST;
      const { idempotencyKey, ...rest } = options;
      const key =
        idempotencyKey === undefined || batch === 0 ? idempotencyKey : `${idempotencyKey}:${batch}`;
      await this.#client.request("post", "/conversations/{id}/turns", {
        path: { id },
        body: { turns: turns.slice(start, start + TURNS_PER_REQUEST) },
        options: key === undefined ? rest : { ...rest, idempotencyKey: key },
      });
    }
  }

  /** The stored turns, partial ones included, in start order. */
  list(id: string, params?: ListParams, options?: RequestOptions): PagePromise<Turn> {
    return this.#client.list("/conversations/{id}/turns", { id }, params, options);
  }
}

export class ConversationMoments {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /** In the order they were let go. */
  list(id: string, params?: ListParams, options?: RequestOptions): PagePromise<Moment> {
    return this.#client.list("/conversations/{id}/moments", { id }, params, options);
  }
}

export class ConversationAudio {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /**
   * Grants a WebSocket that streams one source of the conversation's audio, for your backend to
   * hand to the browser that captures it (`recordAudio`'s `getSession`). Its `url` opens the socket
   * once, within a minute, with no API key, so mint one for every connection, reconnects included.
   * A source already streaming answers 409 `conflict.audio_source_streaming`.
   */
  createSession(
    conversationId: string,
    params: CreateAudioSessionParams,
    options?: RequestOptions
  ): Promise<AudioSession> {
    return this.#client.request("post", "/conversations/{id}/audio-sessions", {
      path: { id: conversationId },
      body: { encoding: "linear16", ...params },
      options,
    }) as Promise<AudioSession>;
  }
}

export class ConversationDeliveries {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /**
   * The deliveries of the conversation's events, newest first: to the organization's webhooks and
   * destinations and to the conversation's own webhook.
   */
  list(
    id: string,
    params?: ListParams,
    options?: RequestOptions
  ): PagePromise<ConversationDelivery> {
    return this.#client.list("/conversations/{id}/deliveries", { id }, params, options);
  }
}

/** The organization's test events, for development. */
export class Events {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /**
   * Follows the events of every test conversation in the organization, as a test webhook subscribed to
   * `*` would get them, from now on and until `signal` aborts. It is for development: a live key is
   * refused with a 403 `forbidden.event_stream_live_key`, and production uses webhooks.
   *
   * ```ts
   * for await (const event of sparkle.events.stream()) {
   *   if (event.type === "moment.detected") console.log(event.data.conversation_id, event.data.text);
   * }
   * ```
   *
   * The API holds events for up to 15 minutes after a connection drops. When some after the last one
   * received are gone, a `stream.reset` event says so and the stream goes on. An outage can lose events
   * without one.
   *
   * An organization can have 25 of these streams open. One more is refused with a 429, so it keeps
   * retrying until there is room.
   */
  stream(options: EventStreamOptions = {}): EventStream<OrganizationEvent> {
    return new EventStream<OrganizationEvent>(
      (lastEventId, signal) => this.#client.openStream("/events/stream", {}, lastEventId, signal),
      { ...options, closeOnEnd: false }
    );
  }
}

/** Custom moments: moment types written in plain English. */
export class Moments {
  readonly templates: MomentTemplates;
  readonly packs: MomentPacks;
  readonly versions: MomentVersions;
  readonly fires: MomentFires;
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
    this.templates = new MomentTemplates(client);
    this.packs = new MomentPacks(client);
    this.versions = new MomentVersions(client);
    this.fires = new MomentFires(client);
  }

  /** Defines a custom moment, a draft at version 1 until an update makes it live. */
  create(params: CreateCustomMomentParams, options?: RequestOptions): Promise<CustomMoment> {
    return this.#client.request("post", "/moments", { body: params, options });
  }

  get(id: string, options?: RequestOptions): Promise<CustomMoment> {
    return this.#client.request("get", "/moments/{id}", { path: { id }, options });
  }

  /** Newest first. */
  list(params?: ListParams, options?: RequestOptions): PagePromise<CustomMoment> {
    return this.#client.list("/moments", undefined, params, options);
  }

  /** Send only the fields to change; `status: "live"` makes it run on conversations. */
  update(
    id: string,
    params: UpdateCustomMomentParams,
    options?: RequestOptions
  ): Promise<CustomMoment> {
    return this.#client.request("put", "/moments/{id}", { path: { id }, body: params, options });
  }

  delete(id: string, options?: RequestOptions): Promise<void> {
    return this.#client.request("delete", "/moments/{id}", { path: { id }, options });
  }

  /**
   * Runs a custom moment over up to 1,000 turns, or a stored conversation's, as it would run live:
   * an unsaved `definition`, or a saved one by id, its current version or `version`. With
   * `expected`, the result scores it against those turn ids.
   *
   * An attempt may take 100 seconds unless `options.timeoutMs` says otherwise. A timeout is never
   * retried: the timed-out run may still be going, and a retry with its Idempotency-Key would only
   * conflict with it. Other retryable failures retry as usual.
   */
  evaluate(
    params: EvaluateCustomMomentDraftParams,
    options?: RequestOptions
  ): Promise<CustomMomentEvaluation>;
  evaluate(
    id: string,
    params: EvaluateCustomMomentParams,
    options?: RequestOptions
  ): Promise<CustomMomentEvaluation>;
  evaluate(
    idOrDraft: string | EvaluateCustomMomentDraftParams,
    paramsOrOptions?: EvaluateCustomMomentParams | RequestOptions,
    options?: RequestOptions
  ): Promise<CustomMomentEvaluation> {
    if (typeof idOrDraft !== "string") {
      const draftOptions = paramsOrOptions as RequestOptions | undefined;
      return this.#client.request("post", "/moments/evaluate", {
        body: idOrDraft,
        options: { ...draftOptions, timeoutMs: draftOptions?.timeoutMs ?? EVALUATE_TIMEOUT_MS },
        retryTimeout: false,
      });
    }
    return this.#client.request("post", "/moments/{id}/evaluate", {
      path: { id: idOrDraft },
      body: paramsOrOptions as EvaluateCustomMomentParams,
      options: { ...options, timeoutMs: options?.timeoutMs ?? EVALUATE_TIMEOUT_MS },
      retryTimeout: false,
    });
  }
}

/**
 * A custom moment's versions. An edit makes a draft version; run it in shadow beside the live one
 * to compare what each detects, then promote it.
 */
export class MomentVersions {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /**
   * Every version, newest first, with the moments each detected since `since` (a week ago when
   * absent), and the shadow compared with the live version while one runs.
   */
  list(
    id: string,
    params?: ListCustomMomentVersionsParams,
    options?: RequestOptions
  ): Promise<CustomMomentVersions> {
    return this.#client.request("get", "/moments/{id}/versions", {
      path: { id },
      ...(params ? { query: params } : {}),
      options,
    });
  }

  /**
   * Runs version `n` beside the live one on live conversations. Its moments are kept for the
   * comparison and never sent to streams or webhooks.
   */
  shadow(id: string, n: number, options?: RequestOptions): Promise<CustomMoment> {
    return this.#client.request("post", "/moments/{id}/versions/{n}/shadow", {
      path: { id, n },
      options,
    });
  }

  /**
   * Stops version `n` running in shadow without promoting it: it returns to draft, and the moments
   * it already detected stay for the comparison. Stopping a version not in shadow changes nothing.
   */
  stopShadow(id: string, n: number, options?: RequestOptions): Promise<void> {
    return this.#client.request("delete", "/moments/{id}/versions/{n}/shadow", {
      path: { id, n },
      options,
    });
  }

  /** Makes version `n` the live one: the previous live version is archived and a shadow ends. */
  promote(id: string, n: number, options?: RequestOptions): Promise<CustomMoment> {
    return this.#client.request("post", "/moments/{id}/versions/{n}/promote", {
      path: { id, n },
      options,
    });
  }
}

/** Where a custom moment fired, across the organization's conversations. */
export class MomentFires {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /**
   * The moments it detected since `since` (a week ago when absent), newest first: the ones it sent,
   * plus with `include_shadow` those a version in shadow detected. `version` keeps one version's.
   */
  list(
    id: string,
    params?: ListCustomMomentFiresParams,
    options?: RequestOptions
  ): PagePromise<CustomMomentFire> {
    return this.#client.list("/moments/{id}/fires", { id }, params, options);
  }
}

export class MomentTemplates {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /**
   * The ready-made custom moments, each with the organization's own once it has one. When
   * `included_in_plan` is false, read `description` and `example`: its wording (`when`, `not_when` and
   * `examples`) comes empty.
   */
  list(options?: RequestOptions): Promise<CustomMomentTemplate[]> {
    return this.#client.request("get", "/moments/templates", { options });
  }

  /**
   * Creates the organization's custom moment from a template, live at once. One your plan doesn't
   * include is refused with `plan.capability_required`.
   */
  enable(name: string, options?: RequestOptions): Promise<CustomMoment> {
    return this.#client.request("post", "/moments/templates/{key}/enable", {
      path: { key: name },
      options,
    });
  }
}

/** Sets of ready-made custom moments, each for one kind of call. */
export class MomentPacks {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /**
   * Every pack, in `packs`, each moment with the organization's own once it has one. A pack's
   * `included_in_plan` says whether your plan can enable it.
   */
  list(options?: RequestOptions): Promise<MomentPackList> {
    return this.#client.request("get", "/moments/packs", { options });
  }

  /**
   * Creates the pack's custom moments, live at once, in `enabled`. Those the organization already has
   * are left as they are, in `kept`: a draft or disabled one still isn't running. When the new ones
   * don't all fit your limits, none is created. The meetings pack is on every plan; the others need a
   * paid one, and are refused with `plan.capability_required` without it.
   */
  enable(name: string, options?: RequestOptions): Promise<EnabledMomentPack> {
    return this.#client.request("post", "/moments/packs/{name}/enable", {
      path: { name },
      options,
    });
  }
}

/**
 * Connections to transcript vendors. Every call a vendor sends to a connection's receiver URL becomes
 * a conversation of its own.
 */
export class Connections {
  readonly events: ConnectionEvents;
  readonly payloads: ConnectionPayloads;
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
    this.events = new ConnectionEvents(client);
    this.payloads = new ConnectionPayloads(client);
  }

  /**
   * Sets up a connection. Its `receiver_url`, and a signed webhook connection's `signing_secret`,
   * are shown only here.
   */
  create(params: CreateConnectionParams, options?: RequestOptions): Promise<CreatedConnection> {
    return this.#client.request("post", "/connections", {
      body: params,
      options,
    }) as Promise<CreatedConnection>;
  }

  get(id: string, options?: RequestOptions): Promise<Connection> {
    return this.#client.request("get", "/connections/{id}", { path: { id }, options });
  }

  /** Newest first. */
  list(params?: ListParams, options?: RequestOptions): PagePromise<Connection> {
    return this.#client.list("/connections", undefined, params, options);
  }

  /**
   * Send only the fields to change. New `credentials` replace the stored ones and `{}` removes them;
   * `moment_types` apply to the calls that start from then on.
   */
  update(
    id: string,
    params: UpdateConnectionParams,
    options?: RequestOptions
  ): Promise<Connection> {
    return this.#client.request("patch", "/connections/{id}", {
      path: { id },
      body: params,
      options,
    });
  }

  /** Its URL stops at once; the conversations its calls created stay. */
  delete(id: string, options?: RequestOptions): Promise<void> {
    return this.#client.request("delete", "/connections/{id}", { path: { id }, options });
  }

  /** Replaces the receiver URL, shown only here. The old one stops at once. */
  rotateUrl(id: string, options?: RequestOptions): Promise<CreatedConnection> {
    return this.#client.request("post", "/connections/{id}/rotate-url", {
      path: { id },
      options,
    }) as Promise<CreatedConnection>;
  }

  /**
   * Sends a sample call of the vendor's through the connection. It becomes a test conversation,
   * whatever the connection's environment. A refused call resolves too, with its `error_code`.
   */
  test(id: string, options?: RequestOptions): Promise<ConnectionTestResult> {
    return this.#client.request("post", "/connections/{id}/test", { path: { id }, options });
  }
}

export class ConnectionEvents {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /**
   * The latest 50 requests to the connection's URL that carried a call's turns or its end, newest
   * first, in `items`. There are no more pages.
   */
  list(id: string, options?: RequestOptions): Promise<ConnectionEventList> {
    return this.#client.request("get", "/connections/{id}/events", { path: { id }, options });
  }
}

/** What a webhook connection kept of the requests to its URL. */
export class ConnectionPayloads {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /**
   * The latest 50 of the last 24 hours, newest first, in `items`, each with the start of its body.
   * There are no more pages.
   */
  list(id: string, options?: RequestOptions): Promise<ConnectionPayloadList> {
    return this.#client.request("get", "/connections/{id}/payloads", { path: { id }, options });
  }

  /**
   * Runs a payload through the connection again, as if it had just arrived. A whole transcript whose
   * call already has a conversation imports nothing again.
   */
  rerun(id: string, payloadId: string, options?: RequestOptions): Promise<ConnectionTestResult> {
    return this.#client.request("post", "/connections/{id}/payloads/{payload_id}/rerun", {
      path: { id, payload_id: payloadId },
      options,
    });
  }
}

export class Me {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /** The credential in use, with its company and organization: a way to check that a key works. */
  get(options?: RequestOptions): Promise<AuthenticatedPrincipal> {
    return this.#client.request("get", "/me", { options });
  }
}

export class Organizations {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /**
   * The organizations you can use, by name, all in one page. An API key gets the one it belongs to.
   */
  list(options?: RequestOptions): PagePromise<Organization> {
    return this.#client.list("/organizations", undefined, undefined, options);
  }
}

export class Plan {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /** The company's plan, its limits, where -1 is unlimited, and this month's usage. */
  get(options?: RequestOptions): Promise<PlanOverview> {
    return this.#client.request("get", "/plan", { options });
  }
}

export class Webhooks {
  readonly deliveries: WebhookDeliveries;
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
    this.deliveries = new WebhookDeliveries(client);
  }

  /**
   * Subscribes a URL and sends it a webhook.ping. The signing `secret` is shown only here. With
   * `moment_kinds` it gets only those kinds of moment; left out or `[]`, every one.
   */
  create(params: CreateWebhookParams, options?: RequestOptions): Promise<WebhookCreated> {
    return this.#client.request("post", "/webhooks", { body: params, options });
  }

  get(id: string, options?: RequestOptions): Promise<WebhookSubscription> {
    return this.#client.request("get", "/webhooks/{id}", { path: { id }, options });
  }

  /** The organization's subscriptions; a conversation's own webhook is not among them. */
  list(params?: ListParams, options?: RequestOptions): PagePromise<WebhookSubscription> {
    return this.#client.list("/webhooks", undefined, params, options);
  }

  /**
   * Send only the fields to change; a new URL gets a webhook.ping. `moment_kinds: []` goes back to
   * every moment.
   */
  update(
    id: string,
    params: UpdateWebhookParams,
    options?: RequestOptions
  ): Promise<WebhookSubscription> {
    return this.#client.request("put", "/webhooks/{id}", { path: { id }, body: params, options });
  }

  delete(id: string, options?: RequestOptions): Promise<void> {
    return this.#client.request("delete", "/webhooks/{id}", { path: { id }, options });
  }

  /**
   * Replaces the signing secret; the new one is shown only here. The old one keeps signing beside it
   * for `expires_in` seconds, a day when left out; `0` retires it at once, as after a leak.
   */
  rotateSecret(
    id: string,
    params: RotateWebhookSecretParams = {},
    options?: RequestOptions
  ): Promise<RotatedWebhookSecret> {
    return this.#client.request("post", "/webhooks/{id}/rotate-secret", {
      path: { id },
      body: params,
      options,
    });
  }

  /**
   * Delivers a webhook.ping now and resolves with what the URL answered. A failed delivery resolves
   * too, with `success: false`.
   */
  test(id: string, options?: RequestOptions): Promise<WebhookTestResult> {
    return this.#client.request("post", "/webhooks/{id}/test", { path: { id }, options });
  }
}

export class WebhookDeliveries {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /** One subscription's deliveries, newest first. */
  list(
    webhookId: string,
    params?: ListParams,
    options?: RequestOptions
  ): PagePromise<WebhookDelivery> {
    return this.#client.list("/webhooks/{id}/deliveries", { id: webhookId }, params, options);
  }

  /**
   * Sends a delivery's payload again, to the subscription's current URL, as a new delivery whose
   * `replay_of` names the original.
   */
  replay(
    webhookId: string,
    deliveryId: string,
    options?: RequestOptions
  ): Promise<WebhookDelivery> {
    return this.#client.request("post", "/webhooks/{id}/deliveries/{deliveryId}/replay", {
      path: { id: webhookId, deliveryId },
      options,
    });
  }

  /**
   * Replays, oldest first, up to 500 of the deliveries skipped while the subscription was paused,
   * each as a new delivery whose `replay_of` names it. Call again while `has_more`; a skipped
   * delivery already replayed is left out, so a second call replays only the rest. Like any replay,
   * each is sent even while the subscription is paused: fix the endpoint and re-enable it first.
   */
  replaySkipped(webhookId: string, options?: RequestOptions): Promise<ReplayedSkippedDeliveries> {
    return this.#client.request("post", "/webhooks/{id}/deliveries/replay-skipped", {
      path: { id: webhookId },
      options,
    });
  }
}

/**
 * Where moments go without a server of yours in between: Slack, Zapier, n8n, or any API that takes a
 * JSON request. Webhooks are listed here too, and created and changed with `webhooks`.
 */
export class Destinations {
  readonly deliveries: DestinationDeliveries;
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
    this.deliveries = new DestinationDeliveries(client);
  }

  /**
   * Sends each moment of the kinds in `moment_kinds` to a URL, as the JSON in `body`. Nothing is sent
   * until a moment matches; `test` tries it now. The whole URL and the headers' values are never shown
   * again.
   */
  create(params: CreateDestinationParams, options?: RequestOptions): Promise<Destination> {
    return this.#client.request("post", "/destinations", { body: params, options });
  }

  /** An http destination or a webhook. */
  get(id: string, options?: RequestOptions): Promise<Destination> {
    return this.#client.request("get", "/destinations/{id}", { path: { id }, options });
  }

  /** Newest first, webhooks included. */
  list(params?: ListParams, options?: RequestOptions): PagePromise<Destination> {
    return this.#client.list("/destinations", undefined, params, options);
  }

  /**
   * Send only the fields to change; `headers` replaces all of them. Change a webhook with
   * `webhooks.update`.
   */
  update(
    id: string,
    params: UpdateDestinationParams,
    options?: RequestOptions
  ): Promise<Destination> {
    return this.#client.request("put", "/destinations/{id}", {
      path: { id },
      body: params,
      options,
    });
  }

  /** Deletes its deliveries too. Delete a webhook with `webhooks.delete`. */
  delete(id: string, options?: RequestOptions): Promise<void> {
    return this.#client.request("delete", "/destinations/{id}", { path: { id }, options });
  }

  /**
   * Sends a made-up moment now, even while the destination is off, and resolves with what the URL
   * answered. On Slack, a message appears in the channel. A failed delivery resolves too, with
   * `success: false`.
   */
  test(id: string, options?: RequestOptions): Promise<DestinationTestResult> {
    return this.#client.request("post", "/destinations/{id}/test", { path: { id }, options });
  }
}

export class DestinationDeliveries {
  readonly #client: HttpClient;

  constructor(client: HttpClient) {
    this.#client = client;
  }

  /** What an http destination was sent, newest first. */
  list(
    destinationId: string,
    params?: ListParams,
    options?: RequestOptions
  ): PagePromise<DestinationDelivery> {
    return this.#client.list(
      "/destinations/{id}/deliveries",
      { id: destinationId },
      params,
      options
    );
  }

  /**
   * Sends a delivery's JSON again, to the destination's current URL, as a new delivery whose
   * `replay_of` names the original. One that was never sent, as when a call lacked a piece of metadata,
   * is written from the destination's current `body`: fix that first.
   */
  replay(
    destinationId: string,
    deliveryId: string,
    options?: RequestOptions
  ): Promise<DestinationDelivery> {
    return this.#client.request("post", "/destinations/{id}/deliveries/{deliveryId}/replay", {
      path: { id: destinationId, deliveryId },
      options,
    });
  }

  /**
   * Replays, oldest first, up to 500 of the deliveries skipped while the destination was paused, each
   * as a new delivery whose `replay_of` names it. Call again while `has_more`; a skipped delivery
   * already replayed is left out. Each is sent even while the destination is paused: fix what made it
   * fail and switch it back on first.
   */
  replaySkipped(
    destinationId: string,
    options?: RequestOptions
  ): Promise<ReplayedSkippedDeliveries> {
    return this.#client.request("post", "/destinations/{id}/deliveries/replay-skipped", {
      path: { id: destinationId },
      options,
    });
  }
}
