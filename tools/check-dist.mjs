#!/usr/bin/env node
/**
 * Release sanity checks for PaperLens. Run after `npm run build`.
 * Usage: node tools/check-dist.mjs
 */
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const failures = [];
const notes = [];

function check(condition, message) {
  if (!condition) failures.push(message);
}

function read(file) {
  return fs.readFileSync(path.join(root, file), "utf8");
}

for (const file of ["main.js", "manifest.json", "styles.css", "versions.json", "README.md", "LICENSE"]) {
  check(fs.existsSync(path.join(root, file)), `missing ${file}`);
}

if (fs.existsSync(path.join(root, "manifest.json"))) {
  const manifest = JSON.parse(read("manifest.json"));
  const versions = JSON.parse(read("versions.json"));
  const pkg = JSON.parse(read("package.json"));

  check(/^[a-z0-9-]+$/.test(manifest.id), "manifest.id must be lowercase letters/numbers/hyphens");
  check(!manifest.id.includes("obsidian"), "manifest.id must not contain 'obsidian'");
  check(!manifest.id.endsWith("plugin"), "manifest.id must not end with 'plugin'");
  check(/^\d+\.\d+\.\d+$/.test(manifest.version), "manifest.version must be x.y.z");
  check(manifest.version === pkg.version, "manifest.version and package.json version differ");
  check(/^\d+\.\d+\.\d+$/.test(manifest.minAppVersion), "manifest.minAppVersion must be x.y.z");
  check(versions[manifest.version] === manifest.minAppVersion, "versions.json entry missing or mismatched");
  check(typeof manifest.author === "string" && manifest.author.trim().length > 0, "manifest.author is empty");
  check(manifest.isDesktopOnly === false, "expected isDesktopOnly: false");
  notes.push(`plugin ${manifest.name} ${manifest.version} (min ${manifest.minAppVersion}, desktopOnly=${manifest.isDesktopOnly})`);
}

if (fs.existsSync(path.join(root, "main.js"))) {
  const bundle = read("main.js");
  const size = fs.statSync(path.join(root, "main.js")).size;
  notes.push(`main.js ${(size / 1024).toFixed(1)} KiB`);
  check(size > 10_000, "main.js looks too small — build may have failed");
  check(size < 1_500_000, "main.js is unexpectedly large (pdfjs should not be bundled)");
  check(!bundle.includes("pdf.worker"), "bundle still contains a PDF.js worker — use loadPdfJs()");
  check(!/\beval\s*\(/.test(bundle), "bundle contains eval(");
  check(!/new\s+Function\s*\(/.test(bundle), "bundle contains new Function(");
  check(!bundle.includes("createElement(\"style\")"), "bundle injects a <style> element");
}

const srcFiles = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(ts|css)$/.test(entry.name)) srcFiles.push(full);
  }
}
walk(path.join(root, "src"));

for (const file of srcFiles) {
  const rel = path.relative(root, file);
  const text = fs.readFileSync(file, "utf8");
  check(!/\.innerHTML\s*=/.test(text), `${rel} assigns innerHTML`);
  check(!/insertAdjacentHTML/.test(text), `${rel} uses insertAdjacentHTML`);
  check(!/\beval\s*\(/.test(text), `${rel} uses eval`);
  check(!/new\s+Function\s*\(/.test(text), `${rel} uses new Function(`);
  check(!/<style|<link/.test(text), `${rel} injects style/link tags`);
}

if (srcFiles.length === 0) failures.push("no source files found");

for (const note of notes) console.log("· " + note);
if (failures.length > 0) {
  console.error("\nFAILED:");
  for (const failure of failures) console.error("  ✗ " + failure);
  process.exit(1);
}
console.log("All distribution checks passed.");
