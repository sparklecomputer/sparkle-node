# Changelog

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
