import { HttpClient, type ClientOptions } from "./core.js";
import {
  Connections,
  Conversations,
  Destinations,
  Events,
  Me,
  Moments,
  Organizations,
  Plan,
  Webhooks,
} from "./resources.js";
import { verifyWebhook } from "./webhooks.js";

/**
 * The Sparkle API client:
 *
 * ```ts
 * const sparkle = new Sparkle(); // reads SPARKLE_API_KEY
 * const { conversation } = await sparkle.conversations.create({ title: "Weekly sync" });
 * ```
 */
export class Sparkle {
  /** Webhook helpers that need no API key, for the handler receiving the deliveries. */
  static readonly webhooks = { verify: verifyWebhook };

  readonly conversations: Conversations;
  /** Every test conversation of the organization at once, for development. */
  readonly events: Events;
  /** Custom moments. */
  readonly moments: Moments;
  /** Transcript vendors that send every call to a URL of their own. */
  readonly connections: Connections;
  readonly webhooks: Webhooks;
  /** Slack, Zapier, n8n or any API that takes JSON, sent the moments you choose. */
  readonly destinations: Destinations;
  readonly me: Me;
  readonly organizations: Organizations;
  readonly plan: Plan;

  /**
   * @param apiKey `spk_test_…`, `spk_live_…` or a personal access token, `pat_…`; the
   * `SPARKLE_API_KEY` variable when absent.
   */
  constructor(apiKey?: string, options: ClientOptions = {}) {
    const key = apiKey ?? readEnv("SPARKLE_API_KEY");
    if (!key) {
      throw new Error(
        "Missing API key: pass it to new Sparkle(apiKey) or set the SPARKLE_API_KEY variable."
      );
    }
    const baseUrl = options.baseUrl || readEnv("SPARKLE_BASE_URL");
    const client = new HttpClient(key, { ...options, baseUrl });
    this.conversations = new Conversations(client);
    this.events = new Events(client);
    this.moments = new Moments(client);
    this.connections = new Connections(client);
    this.webhooks = new Webhooks(client);
    this.destinations = new Destinations(client);
    this.me = new Me(client);
    this.organizations = new Organizations(client);
    this.plan = new Plan(client);
  }
}

// Browsers and some edge runtimes have no process, and Deno throws on a variable it has no
// permission to read.
function readEnv(name: string): string | undefined {
  try {
    return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
      ?.env?.[name];
  } catch {
    return undefined;
  }
}

export type { AudioSessionRequest } from "./audio.js";
export type { ClientOptions, Fetch, RequestOptions } from "./core.js";
export { Page, PagePromise } from "./core.js";
export { SparkleError, SparkleSignatureError } from "./errors.js";
export type { EventStream, EventStreamOptions, StreamOptions } from "./stream.js";
export type * from "./types.js";
export type { components, paths, webhooks } from "./v1.gen.js";
export type { VerifyOptions, WebhookHeaders } from "./webhooks.js";
