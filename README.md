# @sparklecomputer/sdk

The TypeScript SDK for [Sparkle](https://www.sparkle.ai): send a live transcript, get a typed event
the moment something happens in the conversation, such as a decision, a request or a knowledge gap.

- Typed end to end from the API's OpenAPI spec
- Built on the web platform alone (fetch, streams, Web Crypto), for Node 20+, Bun, Deno, browsers
  and edge runtimes such as Cloudflare Workers
- No runtime dependencies; ESM and CommonJS

```bash
npm install @sparklecomputer/sdk
```

The [examples repository](https://github.com/sparklecomputer/sparkle-examples) has sample apps to start
from.

## Quickstart

### 1. Create a conversation

Get an API key from the dashboard and set it as `SPARKLE_API_KEY`. Use a `spk_test_…` key while you
build: test keys are never billed.

```ts
import { Sparkle } from "@sparklecomputer/sdk";

const sparkle = new Sparkle(); // reads SPARKLE_API_KEY

const { conversation, webhook } = await sparkle.conversations.create({
  title: "Acme renewal",
  moment_types: ["decision", "request.do", "knowledge_gap"],
  webhook_url: "https://yourapp.com/hooks/sparkle",
});
// webhook.secret signs this conversation's deliveries. It is shown only here, so store it.
```

Leave out `moment_types` to detect every built-in kind and every live custom moment.

### 2. Send turns

Send what was said as it is said. Each turn has your own `id`: sending the same `id` again replaces
the turn, so interim text and corrections never duplicate. Only `final` turns are read for moments.

```ts
await sparkle.conversations.turns.send(conversation.id, [
  {
    id: "t_812",
    final: true,
    speaker: "spk_2", // stable per person
    name: "Dana Ruiz",
    channel: "remote", // mic for whoever runs the capture, remote for everyone else
    start: 778.2, // seconds from the conversation's started_at
    end: 781.0,
    text: "I'll get the SSO fix out by Friday.",
  },
]);
```

Send as many turns as you have: the SDK splits them into requests of 500 and sends them in order.

### 3. Stream moments

```ts
for await (const event of sparkle.conversations.stream(conversation.id)) {
  if (event.type === "moment.detected") {
    const moment = event.data;
    console.log(moment.kind, moment.speaker.name, moment.text);
  }
}
// The loop ends after conversation.ended, once the last moment has arrived.
```

The stream sends the moments already detected first, then each new one as it happens, and
`conversation.ended` after the last. When the call is over, end the conversation from wherever
sends the turns; the moments still pending arrive within seconds, and then the loop above finishes:

```ts
await sparkle.conversations.end(conversation.id);
```

If the connection drops, the stream reconnects and resumes after the last event it received. It
throws a `SparkleError` instead when the API refuses it, for example with a revoked key (401) or an
unknown conversation (404). Options:

```ts
const stream = sparkle.conversations.stream(conversation.id, {
  signal, // stop early: the loop finishes without an error
  lastEventId: saved, // resume after a restart: save stream.lastEventId as you read
  idleTimeoutMs: 90_000, // the default: reconnect after this long without even a heartbeat; 0 = off
  closeOnEnd: false, // keep reading after conversation.ended
});
```

While you develop, `sparkle.events.stream` sends the events of every test conversation in the
organization, with no public URL to set up. It's the stream behind `sparkle listen` in the CLI. It
starts from now and goes on until you stop it:

```ts
const stream = sparkle.events.stream({ signal, lastEventId: saved });
for await (const event of stream) {
  if (event.type === "stream.reset") {
    // Events were missed: list the conversations and moments you need to catch up on.
  } else if (event.type === "moment.detected") {
    console.log(event.data.conversation_id, event.data.kind, event.data.text);
  }
  saved = stream.lastEventId;
}
```

It reconnects and resumes the same way. The API holds events for up to 15 minutes; when some after
the last one you received are gone, `stream.reset` says so and the stream goes on. An event can arrive
twice: drop an `event.id` you already handled. An organization can have 25 of these streams open; one
more is refused with a 429, so it keeps retrying until there is room.

In production, use [webhooks](#4-verify-a-webhook). Live events never go through this stream, and a
live key is refused with a 403 `forbidden.event_stream_live_key`. An outage on our side can also lose
events from it, where a webhook is retried.

To show moments in a web page, relay the stream through your server, which keeps the API key. This
is a Next.js route, `app/api/conversations/[id]/stream/route.ts`; any server built on the standard
`Request` and `Response` works the same way:

```ts
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Check here that the signed-in user may read this conversation.
  return new Sparkle().conversations.relay(id, request);
}
```

The page reads it with `EventSource`, which reconnects and resumes by itself after a drop. It gives
up for good on an error status, which `relay` passes through from the API:

```ts
const events = new EventSource(`/api/conversations/${id}/stream`);
events.addEventListener("moment.detected", ({ data }) => showMoment(JSON.parse(data).data));
events.addEventListener("conversation.ended", () => events.close());
```

### 4. Verify a webhook

Every webhook carries a `Sparkle-Signature` header. `Sparkle.webhooks.verify` checks it against the
raw body and returns the typed event. It throws `SparkleSignatureError` when the signature is
missing, wrong or more than 5 minutes old, and a plain `Error` when the secret is empty.

**Hono** (also Cloudflare Workers, Bun, Deno):

```ts
import { Sparkle, SparkleSignatureError } from "@sparklecomputer/sdk";
import { Hono } from "hono";
import { env } from "hono/adapter"; // a Worker's bindings, or the environment variables elsewhere

const app = new Hono();

app.post("/hooks/sparkle", async (c) => {
  const { SPARKLE_WEBHOOK_SECRET } = env<{ SPARKLE_WEBHOOK_SECRET: string }>(c);
  try {
    const event = await Sparkle.webhooks.verify(
      await c.req.text(),
      c.req.raw.headers,
      SPARKLE_WEBHOOK_SECRET
    );
    if (event.type === "moment.detected" && event.data.kind === "request.do") {
      // Queue the follow-up; answer quickly and do slow work afterwards.
    }
    return c.body(null, 204);
  } catch (error) {
    if (error instanceof SparkleSignatureError) return c.text("invalid signature", 400);
    throw error;
  }
});
```

**Express**: read the body raw, before any JSON parser touches it. Re-encoded JSON won't match.

```ts
import { Sparkle, SparkleSignatureError } from "@sparklecomputer/sdk";
import express from "express";

const app = express();

app.post("/hooks/sparkle", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const event = await Sparkle.webhooks.verify(
      req.body,
      req.headers,
      process.env.SPARKLE_WEBHOOK_SECRET!
    );
    console.log(event.type, event.id);
    res.sendStatus(204);
  } catch (error) {
    if (!(error instanceof SparkleSignatureError)) throw error;
    res.status(400).send("invalid signature");
  }
});
```

An event can arrive more than once, retried or replayed: drop an `event.id` you already handled.

A webhook for every conversation gets every moment unless you choose the kinds. The other events in
`events` still arrive:

```ts
const { webhook, secret } = await sparkle.webhooks.create({
  url: "https://yourapp.com/hooks/sparkle",
  events: ["moment.detected", "conversation.ended"],
  moment_kinds: ["decision", "pricing_objection"], // built-in kinds and your custom moments' names
});
// secret signs its deliveries. It is shown only here, so store it. To get every moment again:
await sparkle.webhooks.update(webhook.id, { moment_kinds: [] });
```

Events can arrive out of order. After `conversation.ended`, you have the whole conversation once you
hold `summary.moments_count` moments. If you chose kinds, add up `summary.moments_by_kind` for those
kinds instead.

## Capture audio in the browser

`@sparklecomputer/sdk/browser` streams the microphone, and optionally a meeting in another tab, to a
conversation; Sparkle transcribes it and stores the turns. The page never holds an API key: your
backend mints each audio session with `sparkle.conversations.audio.createSession` and hands the
page its `url`. Audio is never stored.

```ts
import { recordAudio } from "@sparklecomputer/sdk/browser";

const recording = await recordAudio(conversationId, {
  // Your route: it checks the user, calls the API with its key and passes its answer through.
  getSession: async (request) => {
    const response = await fetch("/api/sparkle/audio-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    const body = await response.json();
    if (!response.ok) throw body; // the API's problem: its status and code decide a retry
    return body; // { url }
  },
  sources: { mic: true, tab: true }, // mic streams as `local`, the tab as `remote`
  onInterim: (text, source) => console.log(source, text),
  onTurn: (turn) => console.log(turn.speaker.key, turn.text), // already stored
  onState: (state) => console.log(state), // connecting, live, reconnecting, stopped
});

recording.pause(); // keepalives only
recording.resume();
await recording.stop(); // flushes the last turns, then releases the devices
```

Call it from a click handler. It reconnects on a fresh session after a drop or a server restart,
waits out a source still held by a dropped connection for about 35 seconds, and rejects with a
`SparkleAudioError` when a device can't be opened. Tab audio needs desktop Chrome or Edge. The docs'
"Capture audio in the browser" guide covers the backend route, errors and limits.

## Events

`SparkleEvent` is a union discriminated on `type`, and `data` narrows with it:

| `type`                 | `data`                                                            |
| ---------------------- | ----------------------------------------------------------------- |
| `moment.detected`      | The moment, with `conversation: { title, metadata, url }`         |
| `conversation.created` | The conversation                                                  |
| `conversation.ended`   | `{ conversation, summary, reason }`, with `summary.moments_count` |
| `conversation.deleted` | `{ id, object: "conversation", deleted: true }`                   |
| `webhook.ping`         | `{}`                                                              |

A conversation's own stream, which you may relay to a web page, leaves your metadata out: there,
`moment.detected` has no `data.conversation`, and the conversation in `conversation.ended` has an empty
`metadata`. Webhooks and `sparkle.events.stream` carry both.

`data.conversation.url` opens the conversation in Sparkle, for people signed in to your organization.

`sparkle.events.stream` yields an `OrganizationEvent`: one of these, or `{ type: "stream.reset" }`,
which has no `id` or `data`.

## Resources

| Call                                                     | API                                                      |
| -------------------------------------------------------- | -------------------------------------------------------- |
| `conversations.create(params)`                           | `POST /conversations`                                    |
| `conversations.import(params)`                           | `POST /conversations/import`                             |
| `conversations.get(id)`                                  | `GET /conversations/{id}`                                |
| `conversations.list(params?)`                            | `GET /conversations`                                     |
| `conversations.end(id)`                                  | `POST /conversations/{id}/end`                           |
| `conversations.delete(id)`                               | `DELETE /conversations/{id}`                             |
| `conversations.stream(id, { signal, lastEventId })`      | `GET /conversations/{id}/stream`                         |
| `conversations.relay(id, request)`                       | `GET /conversations/{id}/stream`, as a `Response`        |
| `conversations.sendBot(id, params)`                      | `POST /conversations/{id}/bot`                           |
| `conversations.deliveries.list(id, params?)`             | `GET /conversations/{id}/deliveries`                     |
| `conversations.turns.send(id, turns)`                    | `POST /conversations/{id}/turns`, 500 per request        |
| `conversations.turns.list(id, params?)`                  | `GET /conversations/{id}/turns`                          |
| `conversations.moments.list(id, params?)`                | `GET /conversations/{id}/moments`                        |
| `conversations.audio.createSession(id, params)`          | `POST /conversations/{id}/audio-sessions`                |
| `events.stream({ signal, lastEventId })`                 | `GET /events/stream`, every test conversation            |
| `moments.create(params)`                                 | `POST /moments`                                          |
| `moments.get(id)` / `update(id, params)` / `delete(id)`  | `/moments/{id}`                                          |
| `moments.list(params?)`                                  | `GET /moments`                                           |
| `moments.evaluate(params)`                               | `POST /moments/evaluate`                                 |
| `moments.evaluate(id, params)`                           | `POST /moments/{id}/evaluate`                            |
| `moments.versions.list(id, { since? })`                  | `GET /moments/{id}/versions`                             |
| `moments.versions.shadow(id, n)` / `promote(id, n)`      | `POST /moments/{id}/versions/{n}/…`                      |
| `moments.versions.stopShadow(id, n)`                     | `DELETE /moments/{id}/versions/{n}/shadow`               |
| `moments.fires.list(id, { since?, version?, … })`        | `GET /moments/{id}/fires`                                |
| `moments.templates.list()` / `enable(name)`              | `/moments/templates`                                     |
| `moments.packs.list()` / `enable(name)`                  | `/moments/packs`                                         |
| `connections.create(params)`                             | `POST /connections`                                      |
| `connections.get(id)` / `update(id, …)` / `delete(id)`   | `/connections/{id}`                                      |
| `connections.list(params?)`                              | `GET /connections`                                       |
| `connections.rotateUrl(id)`                              | `POST /connections/{id}/rotate-url`                      |
| `connections.test(id)`                                   | `POST /connections/{id}/test`                            |
| `connections.events.list(id)`                            | `GET /connections/{id}/events`                           |
| `connections.payloads.list(id)`                          | `GET /connections/{id}/payloads`                         |
| `connections.payloads.rerun(id, payloadId)`              | `POST /connections/{id}/payloads/{payload_id}/rerun`     |
| `webhooks.create(params)`                                | `POST /webhooks`                                         |
| `webhooks.get(id)` / `update(id, params)` / `delete(id)` | `/webhooks/{id}`                                         |
| `webhooks.list(params?)`                                 | `GET /webhooks`                                          |
| `webhooks.rotateSecret(id, { expires_in? })`             | `POST /webhooks/{id}/rotate-secret`                      |
| `webhooks.deliveries.list(webhookId, params?)`           | `GET /webhooks/{id}/deliveries`                          |
| `webhooks.deliveries.replay(webhookId, deliveryId)`      | `POST /webhooks/{id}/deliveries/{deliveryId}/replay`     |
| `webhooks.deliveries.replaySkipped(webhookId)`           | `POST /webhooks/{id}/deliveries/replay-skipped`          |
| `webhooks.test(id)`                                      | `POST /webhooks/{id}/test`                               |
| `destinations.create(params)`                            | `POST /destinations`                                     |
| `destinations.get(id)` / `update(id, …)` / `delete(id)`  | `/destinations/{id}`                                     |
| `destinations.list(params?)`                             | `GET /destinations`, webhooks included                   |
| `destinations.test(id)`                                  | `POST /destinations/{id}/test`                           |
| `destinations.deliveries.list(id, params?)`              | `GET /destinations/{id}/deliveries`                      |
| `destinations.deliveries.replay(id, deliveryId)`         | `POST /destinations/{id}/deliveries/{deliveryId}/replay` |
| `destinations.deliveries.replaySkipped(id)`              | `POST /destinations/{id}/deliveries/replay-skipped`      |
| `me.get()`                                               | `GET /me`                                                |
| `organizations.list()`                                   | `GET /organizations`                                     |
| `plan.get()`                                             | `GET /plan`                                              |

Every method but `stream` and `relay` takes a last `{ idempotencyKey?, signal?, timeoutMs? }` argument;
`timeoutMs` is how long each attempt of that call may take, in place of the client's.

## Destinations

A destination sends the moments you choose straight to Slack, Zapier, n8n or any API that takes JSON,
with no server of yours in between:

```ts
const destination = await sparkle.destinations.create({
  preset: "slack", // or zapier, n8n, custom
  url: "https://hooks.slack.com/services/…",
  moment_kinds: ["decision", "pricing_objection"], // built-in kinds and your custom moments' names
  min_confidence: 0.8,
  body: JSON.stringify({ text: "{{moment.title}} (lead {{conversation.metadata.lead_id}})" }),
});

const result = await sparkle.destinations.test(destination.id); // sends a made-up moment now
console.log(result.success);
```

Leave out `body` to send a ready-made message on Slack, and the `moment.detected` event elsewhere. A
destination created with a test key takes the moments of test conversations, and with a live key those
of live ones; with a personal access token, pass `environment`. When a call has no `lead_id` in its metadata, nothing is sent, and
`sparkle.destinations.deliveries.list(destination.id)` says what was missing.

Requests to a destination are not signed. To receive events on your own server, use a
[webhook](#4-verify-a-webhook).

## Custom moments

`sparkle.moments` holds your own moment types, written in plain English. Their name is the `kind`
their moments carry, beside the built-in kinds.

**Define and evaluate.** Try a definition on a transcript before saving it: your own turns, or a
stored conversation's. Label the turns it should fire on to get hits, misses, false fires and a
suggestion for the wording.

```ts
const definition = {
  name: "pricing_objection",
  when: "The customer pushes back on price, asks for a discount, or compares us to a cheaper option.",
  not_when: "Price is only mentioned, or asked about without resistance.",
};

const trial = await sparkle.moments.evaluate({
  definition,
  conversation_id: "cnv_…",
  expected: ["t_12", "t_40"],
});
console.log(trial.precision, trial.misses, trial.suggestion);
```

An evaluation reads up to 1,000 turns and can take 30 seconds or more, so `evaluate` waits 100
seconds per attempt instead of the client's `timeoutMs`; pass `{ timeoutMs }` to change it. It never
retries a timeout: the first run may still be going, and a retry would only get a 409 for its
`Idempotency-Key`. Other retryable failures retry as usual.

**Enable.** Save it, a draft at version 1, then make it live. From then on, conversations detect it
when their `moment_types` are empty or name it.

```ts
const moment = await sparkle.moments.create(definition);
await sparkle.moments.update(moment.id, { status: "live" });
```

A ready-made one skips both steps: `sparkle.moments.templates.list()` shows them, and
`sparkle.moments.templates.enable("risk_or_blocker")` creates it live. The ones in the meetings pack
are on every plan, and the others need a paid one. When `included_in_plan` is false, you see its
`description` and an `example` line, its wording comes empty, and enabling it is refused.

A pack enables the ready-made ones for one kind of call together. Those you already have stay as they
are:

```ts
const { packs } = await sparkle.moments.packs.list();
console.log(packs.filter((pack) => pack.included_in_plan).map((pack) => pack.name));

const { enabled, kept } = await sparkle.moments.packs.enable("meetings");
// enabled: created and live. kept: yours already; a draft or disabled one still isn't running.
```

**Shadow version 2.** Changing the wording, timing or bar makes a new version while the live one
keeps running. Run version 2 in shadow beside it: its moments are kept for the comparison and
never sent to streams or webhooks.

```ts
const edited = await sparkle.moments.update(moment.id, {
  not_when:
    "Price is only mentioned, asked about without resistance, or about a different product.",
});
await sparkle.moments.versions.shadow(moment.id, edited.version);

// Later: what each version fired on, on the same conversations
const { comparison } = await sparkle.moments.versions.list(moment.id);
console.log(comparison?.both.length, comparison?.only_live.length, comparison?.only_shadow.length);
```

**Promote.** When the shadow does better, make it the live version. The version that was live is
archived.

```ts
await sparkle.moments.versions.promote(moment.id, edited.version);
```

## Pagination

`list` calls that take a `limit` are cursor-paged. Iterate one with `for await` to walk every page, each fetched as the
loop reaches it:

```ts
for await (const conversation of sparkle.conversations.list({ limit: 100 })) {
  console.log(conversation.id, conversation.status);
}
```

Or await it for one page:

```ts
const page = await sparkle.conversations.list();
page.items; // this page
if (page.hasNextPage()) await page.nextPage();
```

## Errors

A failed call rejects with a `SparkleError`, which carries the API's problem details:

```ts
import { SparkleError } from "@sparklecomputer/sdk";

try {
  await sparkle.conversations.get("cnv_missing");
} catch (error) {
  if (error instanceof SparkleError) {
    error.status; // 404
    error.code; // machine-readable, such as "not_found.conversation"
    error.detail; // what went wrong this time
    error.requestId; // quote it to support
    error.isRetryable; // no response, a 408, a 429, a 5xx, or a 409 for a key still in progress
  }
}
```

A request that got no response has `status` 0 and `code` `network.error` or `network.timeout`. A
success whose body isn't JSON, such as a proxy's error page, has `code` `response.invalid_json`. The
SDK never follows a redirect, which could send your key to another site: it fails with `code`
`response.redirect`, and usually means the base URL is wrong.

## Retries and idempotency

A call that fails with `isRetryable` is retried twice with exponential backoff, or after the
`Retry-After` the API asks for; an evaluation's timeout is the exception, never retried. Every POST,
PUT and PATCH carries an `Idempotency-Key`, the same on each retry, so the API runs it once; a retry
that arrives while the first attempt is still running gets a 409 and is retried again. Pass your own
key to make a call safe to repeat across restarts:

```ts
await sparkle.conversations.end(id, { idempotencyKey: `end-${id}` });
```

## Configuration

```ts
const sparkle = new Sparkle("spk_live_…", {
  baseUrl: "https://api.sparkle.ai/public/v1", // the default, unless SPARKLE_BASE_URL is set
  timeoutMs: 60_000, // per attempt
  maxRetries: 2,
  fetch: customFetch, // the global fetch when absent
});
```

Keep live keys on your server: anyone who holds one can act for your organization.

A personal access token (`pat_…`) works in place of an API key. If you have several organizations, list
them to find the ID of the one you want, then pass it as `organizationId`:

```ts
for await (const organization of new Sparkle("pat_…").organizations.list()) {
  console.log(organization.id, organization.name);
}

const sparkle = new Sparkle("pat_…", { organizationId: "org_…" });
```

API keys, and tokens of people with one organization, don't need it.
