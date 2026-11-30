import esbuild from "esbuild";
import path from "path";

const dir = import.meta.dirname;

/**
 * Bundles the smoke harness. PDF.js itself is injected at runtime by the
 * engine (`configurePdfJs`); the harness imports node_modules pdfjs and points
 * `GlobalWorkerOptions.workerSrc` at the served worker file, so the engine
 * bundle contains neither pdfjs nor its worker.
 */
await esbuild.build({
  entryPoints: [path.join(dir, "entry.js")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  outfile: path.join(dir, "bundle.js"),
  logLevel: "info",
  minify: false,
  sourcemap: false,
});
