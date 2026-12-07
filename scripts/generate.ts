/// <reference types="bun-types" />
// Generates the SDK's types from the public API spec. With --check it only fails when the file is
// stale, so CI catches a spec change whose types were never regenerated.
import { readFile, writeFile } from "node:fs/promises";
import openapiTS, { astToString, COMMENT_HEADER } from "openapi-typescript";

const spec = new URL("../openapi.yaml", import.meta.url);
const output = new URL("../src/v1.gen.ts", import.meta.url);

const contents = COMMENT_HEADER + astToString(await openapiTS(spec));

if (!process.argv.includes("--check")) {
  await writeFile(output, contents);
} else if ((await readFile(output, "utf8").catch(() => "")) !== contents) {
  console.error("src/v1.gen.ts is stale: run `bun run generate`.");
  process.exit(1);
}
