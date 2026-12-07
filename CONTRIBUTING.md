# Contributing

Open an issue for a bug or a request. Pull requests are welcome.

You need [Bun](https://bun.sh) 1.4 or later. CI runs these on every pull request:

```bash
bun install
bun run type-check
bun run lint
bun run format:check
bun run test
bun run build
```

`bun run check` fixes the formatting and what lint can fix.

`openapi.yaml` is the public API's spec, and `src/v1.gen.ts` is generated from it. Don't edit either by
hand. When the API changes, update both with [Task](https://taskfile.dev):

```bash
task spec
```

It then runs the tests, which fail when the spec has an operation the SDK has no method for. Add the
method in `src/resources.ts` and its line in `src/resources.test.ts`.

To release, set the version in `package.json` and `CHANGELOG.md`, merge, push a tag of that version,
such as `v0.1.0`, and run `task release`. It publishes to npm and writes the GitHub release, so it needs
`npm login` and a `GITHUB_TOKEN`. `task release:snapshot` tries the build and publishes nothing.
