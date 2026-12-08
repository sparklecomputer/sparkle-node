# Changelog

## 0.2.0

- `destinations`, which send the moments you choose to Slack, Zapier, n8n or any API that takes JSON,
  with their `test` and `deliveries`
- `moments.packs`, sets of ready-made custom moments for one kind of call, enabled together. The meetings
  pack is on every plan, the others on paid plans
- `description`, `example` and `included_in_plan` on each of `moments.templates`. When your plan doesn't
  include one, its wording comes empty and enabling it is refused
- `moment_kinds` on `webhooks.create` and `webhooks.update`, which chooses the moments a webhook gets
- `moment.detected` carries the conversation's title, metadata and `url`, a link that opens it in Sparkle,
  in `data.conversation`, in webhooks and on `events.stream`. A conversation's own stream leaves it out, and the conversation in its
  `conversation.ended` has an empty `metadata`
- The `DetectedMoment` type, for the `data` of `moment.detected`

## 0.1.0

The first version:

- A method for every operation of the public API, typed from its OpenAPI spec
- `conversations.stream`, which reconnects and resumes, and `conversations.relay`, which passes a
  conversation's stream on to a browser
- `events.stream` for the events of every test conversation while you develop
- `Sparkle.webhooks.verify` for signed webhooks
- `recordAudio` in `@sparklecomputer/sdk/browser`, for the microphone and a meeting tab
- Retries with idempotency keys, and cursor pagination
- `organizationId` in the client's options, for a personal access token when you have several
  organizations
- `organizations.list`, the organizations you can use
