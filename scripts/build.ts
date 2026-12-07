/// <reference types="bun-types" />
// Builds dist/esm and dist/cjs: one bundled file per entry each, beside the same declarations.
// dist/cjs is marked commonjs, so TypeScript reads the declarations there as CommonJS for `require`
// callers.
import { execFileSync } from "node:child_process";
import { cp, rm, writeFile } from "node:fs/promises";

const root = new URL("..", import.meta.url).pathname;
await rm(`${root}dist`, { recursive: true, force: true });

for (const format of ["esm", "cjs"] as const) {
  const result = await Bun.build({
    entrypoints: [`${root}src/index.ts`, `${root}src/browser.ts`],
    outdir: `${root}dist/${format}`,
    format,
    target: "browser",
    sourcemap: "linked",
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
}

execFileSync("tsc", ["-p", "tsconfig.build.json", "--outDir", "dist/esm"], {
  cwd: root,
  stdio: "inherit",
});
await cp(`${root}dist/esm`, `${root}dist/cjs`, {
  recursive: true,
  filter: (source) => !source.endsWith(".js") && !source.endsWith(".js.map"),
});
await writeFile(`${root}dist/cjs/package.json`, `${JSON.stringify({ type: "commonjs" })}\n`);
