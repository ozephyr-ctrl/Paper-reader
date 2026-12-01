import puppeteer from "puppeteer-core";
import path from "path";
import { pathToFileURL } from "url";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "design", "screenshots");
const base = pathToFileURL(path.join(root, "design", "preview.html")).href;
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH ?? "/snap/bin/chromium",
  headless: true,
  args: [
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    `--user-data-dir=${path.join(outDir, ".chrome-pp")}`,
  ],
});

const shots = [
  ["light-1440", "", 1440, 1000],
  ["dark-1440", "#dark", 1440, 1000],
  ["welcome-1440", "#welcome", 1440, 1000],
  ["error-1440", "#error", 1440, 1000],
  ["light-1024", "", 1024, 900],
  ["light-430", "", 430, 900],
];

for (const [name, hash, width, height] of shots) {
  const page = await browser.newPage();
  await page.emulateMediaFeatures([
    { name: "prefers-reduced-motion", value: "reduce" },
  ]);
  await page.setViewport({ width, height, deviceScaleFactor: 1.5 });
  await page.goto(base + hash, { waitUntil: "networkidle0", timeout: 60000 });
  await new Promise((r) => setTimeout(r, 800));
  await page.screenshot({ path: `${outDir}/${name}.png`, fullPage: false });
  console.log("saved", name);
  await page.close();
}

await browser.close();
