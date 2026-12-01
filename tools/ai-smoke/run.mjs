import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const outfile = path.join("/tmp/opencode", `paperlens-ai-smoke-${process.pid}.mjs`);

// The bundle assumes Obsidian's renderer globals. Provide `window` before the
// store (and anything else touching timers) is constructed at import time.
globalThis.window ??= globalThis;

await esbuild.build({
  entryPoints: [path.join(here, "tests.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile,
  logLevel: "warning",
  sourcemap: "inline",
});

try {
  await import(pathToFileURL(outfile).href + `?v=${Date.now()}`);
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  fs.rmSync(outfile, { force: true });
}
