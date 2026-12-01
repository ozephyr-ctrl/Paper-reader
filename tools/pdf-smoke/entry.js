/**
 * Real-engine smoke test: loads the actual `src/pdf/engine.ts` against a real
 * PDF, then exercises text extraction, lazy rendering, selection, zoom,
 * paging, scroll restore and destroy.
 */
import * as pdfjs from "pdfjs-dist";
import {
  configurePdfJs,
  isPdfJsConfigured,
  loadPdfDocument,
  extractPaperText,
  PdfViewer,
} from "../../src/pdf/engine";

/**
 * Obsidian provides DOM helpers (createEl/createDiv/createSpan) at runtime.
 * This harness is a plain browser page, so install the subset the engine uses.
 * Each helper creates a child in the element's own document and appends it,
 * matching Obsidian's semantics.
 */
function applyDomOptions(el, options) {
  if (!options) return el;
  if (options.cls) {
    el.className = Array.isArray(options.cls)
      ? options.cls.join(" ")
      : options.cls;
  }
  if (options.text !== undefined) el.textContent = String(options.text);
  if (options.attr) {
    for (const [key, value] of Object.entries(options.attr)) {
      el.setAttribute(key, String(value));
    }
  }
  for (const key of ["title", "type", "value", "placeholder", "href"]) {
    if (options[key] !== undefined) el.setAttribute(key, String(options[key]));
  }
  return el;
}

function installDomHelpers() {
  const proto = Element.prototype;
  if (typeof proto.createEl === "function") return;
  proto.createEl = function createEl(tag, options) {
    const child = applyDomOptions(
      this.ownerDocument.createElement(tag),
      options,
    );
    this.appendChild(child);
    return child;
  };
  proto.createDiv = function createDiv(options) {
    return this.createEl("div", options);
  };
  proto.createSpan = function createSpan(options) {
    return this.createEl("span", options);
  };
  proto.createSvg = function createSvg(tag, options) {
    const child = applyDomOptions(
      this.ownerDocument.createElementNS(
        "http://www.w3.org/2000/svg",
        tag,
      ),
      options,
    );
    this.appendChild(child);
    return child;
  };
}

installDomHelpers();

// Test-only worker wiring: the production plugin relies on Obsidian's
// `loadPdfJs()` worker. The harness points PDF.js at the served worker file,
// so neither pdfjs nor its worker is embedded in the engine bundle.
pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs",
  window.location.href,
).href;
configurePdfJs(pdfjs);
configurePdfJs(pdfjs); // idempotent double-call

const errors = [];
window.addEventListener("error", (event) => {
  errors.push(String(event.message || event.error || "error"));
});
window.addEventListener("unhandledrejection", (event) => {
  errors.push(`unhandledrejection: ${String(event.reason)}`);
});

const steps = [];
function check(name, ok, detail) {
  steps.push({ name, ok: !!ok, detail });
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` — ${detail}` : ""}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, label, timeout = 30000) {
  const start = performance.now();
  let last;
  while (performance.now() - start < timeout) {
    try {
      last = fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(40);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function pageEl(num) {
  return document.querySelector(`.pl-page[data-page="${num}"]`);
}

async function selectPageText(num) {
  const spans = [...(pageEl(num)?.querySelectorAll(".textLayer span") ?? [])].filter(
    (span) => (span.textContent || "").trim().length > 20,
  );
  if (spans.length === 0) return false;
  const range = document.createRange();
  range.selectNodeContents(spans[0]);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  document.querySelector(".pl-document")?.dispatchEvent(
    new MouseEvent("mouseup", { bubbles: true }),
  );
  return true;
}

async function main() {
  const buffer = await (await fetch("./sample.pdf")).arrayBuffer();
  const doc = await loadPdfDocument(buffer);
  check("document loads", doc.numPages > 0, `numPages=${doc.numPages}`);

  /* ---- extraction ------------------------------------------------------ */
  const extractProgress = [];
  const text = await extractPaperText(doc, (done, total) => {
    extractProgress.push([done, total]);
  });
  check("extract has page 1 marker", text.includes("[第 1 页]"), text.slice(0, 40));
  check("extract has page 2 marker", doc.numPages < 2 || text.includes("[第 2 页]"));
  check("extract length", text.length > 500, `length=${text.length}`);
  check(
    "extract progress",
    extractProgress.length === doc.numPages &&
      extractProgress[extractProgress.length - 1][0] === doc.numPages &&
      extractProgress[extractProgress.length - 1][1] === doc.numPages,
  );

  /* ---- viewer ---------------------------------------------------------- */
  const host = document.querySelector(".pl-document");
  const events = {
    pages: [],
    selections: [],
    ready: null,
    progresses: [],
    errors: [],
  };
  const viewer = new PdfViewer(host, doc, {
    onPageChange: (page) => events.pages.push(page),
    onSelectionChange: (selection) => events.selections.push(selection),
    onReady: (meta) => {
      events.ready = meta;
    },
    onProgress: (ratio) => events.progresses.push(ratio),
    onError: (error) => events.errors.push(String(error && error.message)),
  });

  await viewer.render();
  check("onReady fired", events.ready !== null);
  check("ready pageCount", events.ready && events.ready.pageCount === doc.numPages);
  check(
    "page shells created",
    document.querySelectorAll(".pl-page").length === doc.numPages,
    `shells=${document.querySelectorAll(".pl-page").length}`,
  );
  check("initial page 1", events.pages[0] === 1, JSON.stringify(events.pages));
  check("initial progress", events.progresses.length > 0 && events.progresses[0] === 0);

  await waitFor(
    () => {
      const el = pageEl(1);
      const canvas = el?.querySelector("canvas");
      return (
        el &&
        !el.querySelector(".pl-page__skeleton") &&
        canvas &&
        canvas.width > 0 &&
        canvas.height > 0 &&
        el.querySelectorAll(".textLayer span").length > 0
      );
    },
    "page 1 painted with text layer",
  );

  const firstPage = pageEl(1);
  const firstWidth = Number.parseFloat(firstPage.style.width);
  const firstScale = Number.parseFloat(
    firstPage.style.getPropertyValue("--total-scale-factor"),
  );
  check("page width set", firstWidth > 0, String(firstWidth));
  check("total-scale-factor set", firstScale > 0, String(firstScale));
  check(
    "text layer spans",
    firstPage.querySelectorAll(".textLayer span").length > 5,
    `spans=${firstPage.querySelectorAll(".textLayer span").length}`,
  );
  check(
    "lazy: distant pages keep skeleton",
    !!pageEl(doc.numPages)?.querySelector(".pl-page__skeleton"),
  );

  /* ---- selection ------------------------------------------------------- */
  check("selectable text found", await selectPageText(1));
  await waitFor(
    () => events.selections.some((entry) => entry && entry.text),
    "non-empty selection callback",
  );
  const selected = [...events.selections].reverse().find((entry) => entry);
  check("selection text non-empty", selected && selected.text.length > 0);
  check("selection normalized", selected && !/\n/.test(selected.text) && !/\s{2,}/.test(selected.text), selected?.text.slice(0, 40));
  check("selection page", selected && selected.page === 1, String(selected?.page));
  check(
    "selection rect",
    selected && selected.rect && (selected.rect.width > 0 || selected.rect.height > 0),
  );

  /* ---- page text ------------------------------------------------------- */
  const pageOneText = await viewer.getPageText(1);
  check("getPageText(1)", pageOneText.length > 100, `length=${pageOneText.length}`);
  check("getPageText cached", (await viewer.getPageText(1)) === pageOneText);

  /* ---- zoom ------------------------------------------------------------ */
  const beforeZoomWidth = Number.parseFloat(pageEl(1).style.width);
  const beforeZoomScale = Number.parseFloat(
    pageEl(1).style.getPropertyValue("--total-scale-factor"),
  );
  await viewer.setZoom(1.5);
  check("getZoom 1.5", viewer.getZoom() === 1.5);
  const zoomedWidth = Number.parseFloat(pageEl(1).style.width);
  const zoomedScale = Number.parseFloat(
    pageEl(1).style.getPropertyValue("--total-scale-factor"),
  );
  check(
    "zoom relayout width",
    Math.abs(zoomedWidth / beforeZoomWidth - 1.5) < 0.02,
    `${beforeZoomWidth} -> ${zoomedWidth}`,
  );
  check(
    "zoom css scale",
    Math.abs(zoomedScale / beforeZoomScale - 1.5) < 0.01,
    `${beforeZoomScale} -> ${zoomedScale}`,
  );
  await waitFor(
    () =>
      pageEl(1).querySelectorAll(".textLayer span").length > 0 &&
      !pageEl(1).querySelector(".pl-page__skeleton"),
    "page 1 repainted after zoom",
  );
  check(
    "text layer rebuilt at zoom",
    pageEl(1).querySelectorAll(".textLayer span").length > 5,
  );

  await viewer.setZoom(9);
  check("zoom clamped max", viewer.getZoom() === 2.5, String(viewer.getZoom()));
  await viewer.setZoom(0.2);
  check("zoom clamped min", viewer.getZoom() === 0.5, String(viewer.getZoom()));
  await viewer.fitWidth();
  check("fitWidth resets zoom", viewer.getZoom() === 1);

  /* ---- paging / scroll ------------------------------------------------- */
  if (doc.numPages >= 2) {
    viewer.goToPage(2);
    check("goToPage(2)", viewer.getCurrentPage() === 2, String(viewer.getCurrentPage()));
    check("scrollTop moved", viewer.getScrollTop() > 0, String(viewer.getScrollTop()));
    const ratio = viewer.getScrollRatio();
    check("scroll ratio range", ratio > 0 && ratio <= 1, String(ratio));
    await waitFor(
      () => pageEl(2) && !pageEl(2).querySelector(".pl-page__skeleton"),
      "page 2 painted after goToPage",
    );

    viewer.restoreScroll(0);
    check(
      "restoreScroll(0) uses last page",
      viewer.getCurrentPage() === 2,
      String(viewer.getCurrentPage()),
    );

    const pageTwoText = await viewer.getPageText(2);
    check("getPageText(2)", pageTwoText.length > 50, `length=${pageTwoText.length}`);
  }

  const pageCountDiag = events.pages.length;
  viewer.destroy();
  check("destroy clears pages", document.querySelectorAll(".pl-page").length === 0);
  check("no viewer errors", events.errors.length === 0, JSON.stringify(events.errors));
  check("pdf.js injection registered", isPdfJsConfigured());

  /* ---- feature detection: legacy renderTextLayer fallback -------------- */
  const fallbackHost = document.createElement("div");
  fallbackHost.className = "pl-reader";
  fallbackHost.style.cssText =
    "position:fixed;left:-12000px;top:0;width:800px;height:600px;";
  const fallbackDoc = document.createElement("div");
  fallbackDoc.className = "pl-document";
  const fallbackPages = document.createElement("div");
  fallbackPages.className = "pl-pages";
  fallbackDoc.append(fallbackPages);
  fallbackHost.append(fallbackDoc);
  document.body.append(fallbackHost);

  const fallbackCalls = [];
  const fallbackErrors = [];
  const fallbackPdfJs = Object.assign({}, pdfjs, {
    TextLayer: undefined,
    renderTextLayer(options) {
      fallbackCalls.push(options);
      return { promise: Promise.resolve(), cancel() {} };
    },
  });
  configurePdfJs(fallbackPdfJs);
  const fallbackViewer = new PdfViewer(fallbackDoc, doc, {
    onPageChange() {},
    onSelectionChange() {},
    onReady() {},
    onProgress() {},
    onError(error) {
      fallbackErrors.push(String(error));
    },
  });
  await fallbackViewer.render();
  await waitFor(
    () =>
      fallbackCalls.length > 0 &&
      !fallbackHost.querySelector('.pl-page[data-page="1"] .pl-page__skeleton'),
    "legacy renderTextLayer fallback paint",
  );
  check(
    "legacy renderTextLayer fallback used",
    fallbackCalls.length > 0 &&
      fallbackCalls[0].container?.classList?.contains("textLayer"),
  );
  check(
    "fallback viewport passed",
    fallbackCalls[0]?.viewport?.scale > 0,
    String(fallbackCalls[0]?.viewport?.scale),
  );
  check("fallback no errors", fallbackErrors.length === 0, JSON.stringify(fallbackErrors));
  fallbackViewer.destroy();
  fallbackHost.remove();
  configurePdfJs(pdfjs);

  const result = {
    ok: steps.every((step) => step.ok),
    pages: doc.numPages,
    textLength: text.length,
    pageOneTextLength: pageOneText.length,
    selectionSample: (selected?.text ?? "").slice(0, 120),
    selectionCount: events.selections.filter((entry) => entry).length,
    pageChangeCount: pageCountDiag,
    zoom: viewer.getZoom(),
    steps,
    errors,
  };
  document.body.dataset.result = JSON.stringify(result);
  document.title = result.ok && errors.length === 0 ? "OK" : "FAIL";
  const pre = document.createElement("pre");
  pre.id = "result";
  pre.textContent = JSON.stringify(result, null, 2);
  document.body.append(pre);
  document.body.classList.add("done");
}

main().catch((error) => {
  document.title = "FAIL";
  const text = String((error && error.stack) || error);
  document.body.dataset.error = text;
  document.body.dataset.result = JSON.stringify({ ok: false, steps, errors });
  const pre = document.createElement("pre");
  pre.id = "error";
  pre.textContent = text;
  document.body.append(pre);
  document.body.classList.add("failed");
});
