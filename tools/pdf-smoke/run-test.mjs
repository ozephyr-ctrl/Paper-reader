/**
 * Chromium harness for the real PDF engine.
 *
 *   node build.mjs && node run-test.mjs
 *
 * Serves this folder over HTTP (spawning python3 only if nothing is listening
 * on 8123), loads index.html, waits for the in-page assertions, and exits
 * non-zero on failure.
 */
import puppeteer from "puppeteer-core";
import { spawn } from "child_process";
import fs from "fs";
import path from "path";

const dir = import.meta.dirname;
const repoRoot = path.resolve(dir, "../..");
const PORT = 8123;
const URL_BASE = `http://127.0.0.1:${PORT}/tools/pdf-smoke/`;

let server = null;

async function responds(url) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

async function servesHarness() {
  try {
    const response = await fetch(`${URL_BASE}index.html`, {
      signal: AbortSignal.timeout(1500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

if (!(await servesHarness())) {
  if (await responds(`http://127.0.0.1:${PORT}/`)) {
    throw new Error(
      `port ${PORT} is already in use by another server; expected ${URL_BASE}`,
    );
  }
  server = spawn(
    "python3",
    ["-m", "http.server", String(PORT), "--bind", "127.0.0.1", "--directory", repoRoot],
    { stdio: "ignore" },
  );
  const deadline = Date.now() + 10000;
  while (!(await servesHarness())) {
    if (Date.now() > deadline) throw new Error("http.server did not start");
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

const profileDir = path.join(repoRoot, "design", "screenshots", "chrome-pp");
fs.mkdirSync(profileDir, { recursive: true });

const pageErrors = [];
const consoleErrors = [];

const browser = await puppeteer.launch({
  executablePath: "/snap/bin/chromium",
  headless: true,
  args: [
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    `--user-data-dir=${profileDir}`,
  ],
});

let failure = null;
try {
  const page = await browser.newPage();
  await page.setCacheEnabled(false);
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("requestfailed", (request) => {
    // Favicons etc. are irrelevant; anything else is a genuine load failure.
    if (!request.url().includes("favicon")) {
      pageErrors.push(`requestfailed: ${request.url()} ${request.failure()?.errorText ?? ""}`);
    }
  });

  await page.goto(`${URL_BASE}index.html`, { waitUntil: "networkidle0", timeout: 60000 });
  await page.waitForFunction(
    () => document.body.classList.contains("done") || document.body.classList.contains("failed"),
    { timeout: 180000, polling: 200 },
  );

  const snapshot = await page.evaluate(() => ({
    title: document.title,
    result: document.body.dataset.result ? JSON.parse(document.body.dataset.result) : null,
    error: document.body.dataset.error ?? null,
  }));

  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail });

  check("page title", snapshot.title === "OK", snapshot.title);
  check("result present", !!snapshot.result);
  check("in-page ok", snapshot.result?.ok === true, snapshot.error ?? "");
  check("no Chromium page errors", pageErrors.length === 0, JSON.stringify(pageErrors));

  if (snapshot.result?.steps) {
    for (const step of snapshot.result.steps) {
      check(`step: ${step.name}`, step.ok, step.detail);
    }
  }

  const failed = checks.filter((entry) => !entry.ok);
  const report = {
    title: snapshot.title,
    error: snapshot.error,
    pages: snapshot.result?.pages,
    textLength: snapshot.result?.textLength,
    selectionSample: snapshot.result?.selectionSample,
    selectionCount: snapshot.result?.selectionCount,
    zoom: snapshot.result?.zoom,
    pageErrors,
    consoleErrors,
    checks,
  };
  console.log(JSON.stringify(report, null, 2));

  if (failed.length > 0) {
    failure = new Error(`${failed.length} check(s) failed: ${failed.map((f) => f.name).join(", ")}`);
  }
} finally {
  await browser.close();
  if (server) server.kill("SIGTERM");
}

if (failure) {
  console.error(`\nFAILED: ${failure.message}`);
  process.exit(1);
}
console.log("\nAll PDF engine smoke checks passed.");
