/**
 * PaperLens PDF engine — no Obsidian imports, plain browser DOM only.
 *
 * PDF.js is supplied at runtime by the host (`loadPdfJs()` in Obsidian), so the
 * plugin bundle contains neither pdfjs-dist nor its worker. Import it with
 * `configurePdfJs(pdfjs)` once before loading a document.
 *
 * Responsibilities:
 *  - hold the injected PDF.js module (document loading, text layers),
 *  - load documents and extract page/paper text,
 *  - render a lazy, fit-width, zoomable continuous page stack with selectable
 *    PDF.js text layers.
 *
 * All `pdfjs-dist` imports below are type-only and erased at build time.
 */

import type {
  PageViewport,
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask,
} from "pdfjs-dist";

/** The page-reference shape `getPageIndex` accepts. */
type PdfPageRef = Parameters<PDFDocumentProxy["getPageIndex"]>[0];

/* -------------------------------------------------------------------------- */
/* Runtime PDF.js injection                                                    */
/* -------------------------------------------------------------------------- */

type PdfJsModule = typeof import("pdfjs-dist");

let pdfjsModule: PdfJsModule | null = null;

/**
 * Injects the host-provided PDF.js module (e.g. Obsidian's `loadPdfJs()`).
 * Idempotent: repeated calls with the same module are a no-op. The host is
 * responsible for worker setup (`GlobalWorkerOptions.workerSrc`); Obsidian's
 * `loadPdfJs()` already configures it.
 */
export function configurePdfJs(pdfjs: PdfJsModule): void {
  if (pdfjsModule === pdfjs) return;
  pdfjsModule = pdfjs;
}

/** True once `configurePdfJs` has received a module. */
export function isPdfJsConfigured(): boolean {
  return pdfjsModule !== null;
}

function getPdfJs(): PdfJsModule {
  if (!pdfjsModule) {
    throw new Error(
      "PaperLens PDF engine: PDF.js is not configured. Call configurePdfJs(pdfjs) before loadPdfDocument().",
    );
  }
  return pdfjsModule;
}

/* -------------------------------------------------------------------------- */
/* Loading & text extraction                                                   */
/* -------------------------------------------------------------------------- */

export interface PdfMeta {
  pageCount: number;
  title: string | null;
}

/** A flattened PDF bookmark, ready to become one outline row. */
export interface PdfOutlineEntry {
  title: string;
  /** 1-based page number. */
  page: number;
  /** Nesting depth, 1 for top-level bookmarks. */
  level: number;
}

/** Raw shape `getOutline()` reports, kept loose to survive minor API drift. */
interface RawOutlineNode {
  title?: unknown;
  dest?: unknown;
  items?: unknown;
}

export async function loadPdfDocument(data: ArrayBuffer): Promise<PDFDocumentProxy> {
  const pdfjs = getPdfJs();
  const task = pdfjs.getDocument({ data: new Uint8Array(data) });
  return task.promise;
}

type PdfTextContent = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>;

function isTextItem(item: unknown): item is { str: string; hasEOL?: boolean } {
  return (
    typeof item === "object" &&
    item !== null &&
    typeof (item as { str?: unknown }).str === "string"
  );
}

/**
 * Converts PDF.js text items into readable plain text.
 *
 * Line breaks come from `hasEOL` and vertical displacement between runs;
 * horizontal gaps within a line become a single space. Repeated whitespace
 * is collapsed afterwards.
 */
function pageTextFromContent(content: PdfTextContent): string {
  let out = "";
  let lastY: number | null = null;
  let lastEndX: number | null = null;

  for (const raw of content.items) {
    if (!isTextItem(raw)) continue;
    const item = raw as unknown as {
      str: string;
      hasEOL?: boolean;
      transform?: number[];
      width?: number;
      height?: number;
    };

    const str = item.str;
    const transform = Array.isArray(item.transform) ? item.transform : null;
    const x = transform && typeof transform[4] === "number" ? transform[4] : null;
    const y = transform && typeof transform[5] === "number" ? transform[5] : null;
    const width = typeof item.width === "number" ? item.width : 0;
    const height = typeof item.height === "number" ? item.height : 0;

    if (str) {
      if (y !== null && lastY !== null) {
        const lineHeight = height > 0 ? height : 10;
        if (Math.abs(y - lastY) > Math.max(1.5, lineHeight * 0.4)) {
          out += "\n";
          lastEndX = null;
        } else if (
          lastEndX !== null &&
          x !== null &&
          x - lastEndX > Math.max(1.5, lineHeight * 0.18) &&
          !/\s$/.test(out) &&
          !/^\s/.test(str)
        ) {
          out += " ";
        }
      }
      out += str;
      if (x !== null) lastEndX = x + width;
      lastY = y;
    }

    if (item.hasEOL === true) {
      out += "\n";
      lastY = null;
      lastEndX = null;
    }
  }

  return out
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extracts the whole paper as text, one block per page:
 * `[第 1 页]\n\ntext…\n\n[第 2 页]\n\ntext…`
 */
export async function extractPaperText(
  doc: PDFDocumentProxy,
  onProgress?: (done: number, total: number) => void,
): Promise<string> {
  const total = doc.numPages;
  const blocks: string[] = [];
  for (let pageNumber = 1; pageNumber <= total; pageNumber++) {
    const page = await doc.getPage(pageNumber);
    const content = await page.getTextContent();
    const text = pageTextFromContent(content);
    blocks.push(`[第 ${pageNumber} 页]\n\n${text}`);
    onProgress?.(pageNumber, total);
  }
  return blocks.join("\n\n");
}

/* -------------------------------------------------------------------------- */
/* Viewer                                                                      */
/* -------------------------------------------------------------------------- */

export interface PdfViewerCallbacks {
  onPageChange(page: number): void;
  onSelectionChange(selection: { text: string; rect: DOMRect; page?: number } | null): void;
  onReady(meta: PdfMeta): void;
  /** 0..1 reading progress (scroll position). */
  onProgress(ratio: number): void;
  onError?(error: Error): void;
}

interface PageSlot {
  num: number;
  el: HTMLDivElement;
  canvas: HTMLCanvasElement;
  textLayerEl: HTMLDivElement;
  skeleton: HTMLDivElement;
  /** Native (scale = 1) page size, known once the page proxy was loaded. */
  width: number;
  height: number;
  hasNativeSize: boolean;
  /** Scale the canvas/text layer were painted at; 0 = never painted. */
  paintedScale: number;
  renderTask: RenderTask | null;
  textLayer: TextLayerHandle | null;
  token: number;
  queued: boolean;
  paintPromise: Promise<void> | null;
}

/** Handles both the v5/v6 `TextLayer` class and legacy `renderTextLayer`. */
interface TextLayerHandle {
  promise: Promise<void>;
  cancel(): void;
}

interface TextLayerOptions {
  textContentSource: unknown;
  container: HTMLElement;
  viewport: PageViewport;
}

interface TextLayerInstance {
  render(): unknown;
  cancel?(): void;
}

type TextLayerConstructor = new (options: TextLayerOptions) => TextLayerInstance;

interface RenderTextLayerTask {
  promise?: Promise<unknown>;
  cancel?(): void;
}

type RenderTextLayerFn = (
  options: TextLayerOptions,
) => RenderTextLayerTask | Promise<unknown> | void;

/**
 * The host window with the observer constructors. `Window` does not declare
 * them (only the global object does), so name just the two members we use
 * instead of widening the cast to the whole global scope.
 */
interface ObserverHostWindow extends Window {
  IntersectionObserver?: typeof IntersectionObserver;
  ResizeObserver?: typeof ResizeObserver;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.5;
const PAGE_MARGIN = 600;
const MAX_FIT_PAGE_WIDTH = 720;
const MAX_PARALLEL_PAINTS = 2;
/** Outline indentation bottoms out here; deeper bookmarks share a level. */
const MAX_OUTLINE_LEVEL = 6;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isCancelled(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "RenderingCancelledException"
  );
}

function normalizeSelectionText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Creates a text layer using whichever API the injected PDF.js version ships:
 * the `TextLayer` class (5.x/6.x) or legacy `renderTextLayer` (≤4.x).
 */
function createTextLayerHandle(options: TextLayerOptions): TextLayerHandle {
  const pdfjs = getPdfJs() as unknown as {
    TextLayer?: unknown;
    renderTextLayer?: unknown;
  };

  if (typeof pdfjs.TextLayer === "function") {
    const layer = new (pdfjs.TextLayer as TextLayerConstructor)(options);
    return {
      promise: Promise.resolve(layer.render()).then(() => undefined),
      cancel: () => {
        try {
          layer.cancel?.();
        } catch {
          /* already finished */
        }
      },
    };
  }

  if (typeof pdfjs.renderTextLayer === "function") {
    const task = (pdfjs.renderTextLayer as RenderTextLayerFn)(options);
    if (task && typeof (task as Promise<unknown>).then === "function") {
      return {
        promise: Promise.resolve(task as Promise<unknown>).then(() => undefined),
        cancel: () => {
          /* promise-only API has no cancel handle */
        },
      };
    }
    const renderTask = task as RenderTextLayerTask | undefined;
    return {
      promise: Promise.resolve(renderTask?.promise).then(() => undefined),
      cancel: () => {
        try {
          renderTask?.cancel?.();
        } catch {
          /* already finished */
        }
      },
    };
  }

  throw new Error("PDF.js module exposes neither TextLayer nor renderTextLayer.");
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class PdfViewer {
  private readonly scrollEl: HTMLElement;
  private readonly pagesEl: HTMLElement;
  private readonly slots: PageSlot[] = [];

  private readonly textContentCache = new Map<number, Promise<PdfTextContent>>();
  private readonly pageTextCache = new Map<number, string>();

  private renderPromise: Promise<void> | null = null;
  private destroyed = false;
  private rendered = false;

  private baseWidth = 612;
  private baseHeight = 792;
  private fitScale = 1;
  private zoomFactor = 1;
  private scale = 1;

  private currentPage = 0;
  private lastPage = 1;
  private lastProgress = -1;

  private io: IntersectionObserver | null = null;
  private ro: ResizeObserver | null = null;

  private scrollRaf: number | null = null;
  private resizeTimer: number | null = null;
  private selectionTimer: number | null = null;
  private lastSelectionKey: string | null = null;

  private paintQueue: PageSlot[] = [];
  private activePaints = 0;

  private pendingScroll: number | undefined;
  private pendingPage: number | undefined;

  private readonly slotByEl = new Map<Element, PageSlot>();

  private readonly handleScroll = (): void => {
    if (this.scrollRaf !== null) return;
    this.scrollRaf = this.ownerWindow.requestAnimationFrame(() => {
      this.scrollRaf = null;
      this.updateViewportState();
    });
  };

  private readonly handleMouseUp = (): void => {
    this.scheduleSelectionEmit();
  };

  private readonly handleSelectionChange = (): void => {
    this.scheduleSelectionEmit();
  };

  constructor(
    private readonly container: HTMLElement,
    private readonly doc: PDFDocumentProxy,
    private readonly callbacks: PdfViewerCallbacks,
  ) {
    const isPages = container.classList.contains("pl-pages");
    if (isPages) {
      this.pagesEl = container;
      this.scrollEl =
        container.closest<HTMLElement>(".pl-document") ??
        container.parentElement ??
        container;
    } else {
      this.scrollEl = container;
      const existing = container.querySelector<HTMLElement>(".pl-pages");
      if (existing) {
        this.pagesEl = existing;
      } else {
        this.pagesEl = container.createDiv({ cls: "pl-pages" });
      }
    }
  }

  private get ownerDocument(): Document {
    return this.scrollEl.ownerDocument;
  }

  private get ownerWindow(): Window {
    return this.ownerDocument.defaultView ?? window;
  }

  /* ---------------------------------------------------------------------- */
  /* Public API                                                              */
  /* ---------------------------------------------------------------------- */

  render(): Promise<void> {
    if (!this.renderPromise) {
      this.renderPromise = this.doRender();
    }
    return this.renderPromise;
  }

  async setZoom(factor: number): Promise<void> {
    const next = clamp(Number.isFinite(factor) ? factor : 1, MIN_ZOOM, MAX_ZOOM);
    if (!this.rendered) {
      this.zoomFactor = next;
      return;
    }
    this.zoomFactor = next;
    this.fitScale = this.computeFitScale();
    this.relayout();
    const targets = this.visibleSlots(0);
    await Promise.all(targets.map((slot) => this.paintPage(slot).catch(() => undefined)));
    this.updateViewportState(true);
  }

  fitWidth(): Promise<void> {
    return this.setZoom(1);
  }

  getZoom(): number {
    return this.zoomFactor;
  }

  goToPage(page: number): void {
    if (!this.rendered) {
      this.pendingPage = page;
      return;
    }
    const slot = this.slots[clamp(Math.round(page), 1, this.slots.length) - 1];
    if (!slot) return;
    this.enqueuePaint(slot);
    const scrollerRect = this.scrollEl.getBoundingClientRect();
    const pageRect = slot.el.getBoundingClientRect();
    const delta = pageRect.top - scrollerRect.top;
    this.scrollEl.scrollTop = Math.max(0, this.scrollEl.scrollTop + delta);
    this.updateViewportState(true);
  }

  getCurrentPage(): number {
    return this.currentPage || 1;
  }

  async getPageText(page: number): Promise<string> {
    const num = clamp(Math.round(page), 1, this.doc.numPages);
    const cached = this.pageTextCache.get(num);
    if (cached !== undefined) return cached;
    const content = await this.getTextContent(num);
    const text = pageTextFromContent(content);
    this.pageTextCache.set(num, text);
    return text;
  }

  getScrollTop(): number {
    return this.scrollEl.scrollTop;
  }

  getScrollRatio(): number {
    const max = this.scrollEl.scrollHeight - this.scrollEl.clientHeight;
    if (max <= 0) return 0;
    return clamp(this.scrollEl.scrollTop / max, 0, 1);
  }

  /**
   * Flatten the document's bookmark tree into rows the outline can render.
   * Unresolvable or out-of-range destinations are dropped; a PDF without
   * bookmarks (or with a broken outline) resolves to an empty array.
   */
  async getOutline(): Promise<PdfOutlineEntry[]> {
    if (this.destroyed) return [];
    const entries: PdfOutlineEntry[] = [];
    let outline: unknown;
    try {
      outline = await this.doc.getOutline();
    } catch {
      return entries;
    }
    if (!Array.isArray(outline)) return entries;

    const walk = async (items: unknown, level: number): Promise<void> => {
      if (!Array.isArray(items) || level > MAX_OUTLINE_LEVEL) return;
      for (const node of items) {
        if (!node || typeof node !== "object") continue;
        const item = node as RawOutlineNode;
        const title =
          typeof item.title === "string" ? item.title.trim() : "";
        if (title) {
          const page = await this.resolveOutlinePage(item.dest);
          if (page !== null) entries.push({ title, page, level });
        }
        if (Array.isArray(item.items) && item.items.length > 0) {
          await walk(item.items, Math.min(level + 1, MAX_OUTLINE_LEVEL));
        }
      }
    };

    try {
      await walk(outline, 1);
    } catch {
      /* a partially readable outline is still useful */
    }
    return entries;
  }

  /** Resolve a bookmark `dest` to a 1-based page, or null when unusable. */
  private async resolveOutlinePage(dest: unknown): Promise<number | null> {
    let target: unknown = dest;
    if (typeof target === "string") {
      try {
        target = await this.doc.getDestination(target);
      } catch {
        return null;
      }
    }
    if (!Array.isArray(target) || target.length === 0) return null;

    const ref: unknown = target[0];
    // Explicit destinations may carry a raw page index instead of a ref.
    if (typeof ref === "number" && Number.isFinite(ref)) {
      const page = Math.round(ref) + 1;
      return page >= 1 && page <= this.doc.numPages ? page : null;
    }
    if (!ref || typeof ref !== "object") return null;

    try {
      const index = await this.doc.getPageIndex(ref as PdfPageRef);
      const page = index + 1;
      return page >= 1 && page <= this.doc.numPages ? page : null;
    } catch {
      return null;
    }
  }

  restoreScroll(top: number): void {
    this.pendingScroll = top;
    if (this.rendered) {
      this.applyPendingScroll();
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.scrollRaf !== null) {
      this.ownerWindow.cancelAnimationFrame(this.scrollRaf);
      this.scrollRaf = null;
    }
    if (this.resizeTimer !== null) {
      this.ownerWindow.clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    if (this.selectionTimer !== null) {
      this.ownerWindow.clearTimeout(this.selectionTimer);
      this.selectionTimer = null;
    }

    this.io?.disconnect();
    this.io = null;
    this.ro?.disconnect();
    this.ro = null;

    this.scrollEl.removeEventListener("scroll", this.handleScroll);
    this.scrollEl.removeEventListener("mouseup", this.handleMouseUp);
    this.ownerDocument.removeEventListener("selectionchange", this.handleSelectionChange);

    this.paintQueue = [];
    for (const slot of this.slots) {
      slot.token++;
      slot.renderTask?.cancel();
      slot.renderTask = null;
      slot.textLayer?.cancel();
      slot.textLayer = null;
    }
    this.slots.length = 0;
    this.slotByEl.clear();
    this.pagesEl.replaceChildren();
    this.textContentCache.clear();
    this.pageTextCache.clear();
    // The ReaderView owns the document; never call doc.destroy() here.
  }

  /* ---------------------------------------------------------------------- */
  /* Rendering                                                               */
  /* ---------------------------------------------------------------------- */

  private async doRender(): Promise<void> {
    if (this.destroyed) return;
    this.rendered = true;
    try {
      const firstPage = await this.doc.getPage(1);
      const viewport = firstPage.getViewport({ scale: 1 });
      this.baseWidth = viewport.width || 612;
      this.baseHeight = viewport.height || 792;
      this.fitScale = this.computeFitScale();
      this.scale = this.fitScale * this.zoomFactor;

      this.buildShells();
      this.setupObservers();

      const title = await this.readTitle();
      this.callbacks.onReady({ pageCount: this.doc.numPages, title });

      this.applyPendingScroll();
      if (this.pendingPage !== undefined) {
        const page = this.pendingPage;
        this.pendingPage = undefined;
        this.goToPage(page);
      }
      this.repaintVisible();
      this.updateViewportState(true);
    } catch (error) {
      this.callbacks.onError?.(toError(error));
      throw error;
    }
  }

  private buildShells(): void {
    this.pagesEl.replaceChildren();
    this.slots.length = 0;
    this.slotByEl.clear();

    for (let num = 1; num <= this.doc.numPages; num++) {
      const el = this.pagesEl.createDiv({ cls: "pl-page" });
      el.dataset.page = String(num);

      const canvas = el.createEl("canvas");

      const textLayerEl = el.createDiv({ cls: "textLayer" });

      const skeleton = el.createDiv({ cls: "pl-page__skeleton" });

      const slot: PageSlot = {
        num,
        el,
        canvas,
        textLayerEl,
        skeleton,
        width: this.baseWidth,
        height: this.baseHeight,
        hasNativeSize: num === 1,
        paintedScale: 0,
        renderTask: null,
        textLayer: null,
        token: 0,
        queued: false,
        paintPromise: null,
      };
      this.applyShellSize(slot);
      this.slots.push(slot);
      this.slotByEl.set(el, slot);
    }
  }

  private setupObservers(): void {
    this.io?.disconnect();
    const view: ObserverHostWindow = this.ownerWindow;
    const IntersectionObserverCtor =
      view.IntersectionObserver ?? IntersectionObserver;
    const io = new IntersectionObserverCtor(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const slot = this.slotByEl.get(entry.target);
          if (slot) this.enqueuePaint(slot);
        }
        this.updateViewportState();
      },
      { root: this.scrollEl, rootMargin: `${PAGE_MARGIN}px 0px`, threshold: 0 },
    );
    this.io = io;
    for (const slot of this.slots) io.observe(slot.el);

    this.ro?.disconnect();
    const ResizeObserverCtor = view.ResizeObserver ?? ResizeObserver;
    const ro = new ResizeObserverCtor(() => this.scheduleResize());
    this.ro = ro;
    ro.observe(this.scrollEl);

    this.scrollEl.removeEventListener("scroll", this.handleScroll);
    this.scrollEl.addEventListener("scroll", this.handleScroll, { passive: true });
    this.scrollEl.removeEventListener("mouseup", this.handleMouseUp);
    this.scrollEl.addEventListener("mouseup", this.handleMouseUp);
    this.ownerDocument.removeEventListener("selectionchange", this.handleSelectionChange);
    this.ownerDocument.addEventListener("selectionchange", this.handleSelectionChange);
  }

  private computeFitScale(): number {
    const style = this.ownerWindow.getComputedStyle(this.pagesEl);
    const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
    const paddingRight = Number.parseFloat(style.paddingRight) || 0;
    let available = this.pagesEl.clientWidth - paddingLeft - paddingRight;
    if (!Number.isFinite(available) || available < 80) {
      available = Math.max(240, this.scrollEl.clientWidth - 40);
    }
    // Keep the page at a comfortable reading measure on wide screens; the
    // designer's sheet is 720px and the extra canvas becomes whitespace.
    available = Math.min(available, MAX_FIT_PAGE_WIDTH);
    return clamp(available / (this.baseWidth || 612), 0.05, 5);
  }

  private applyShellSize(slot: PageSlot, scale = this.scale): void {
    const width = Math.max(1, Math.round(slot.width * scale));
    const height = Math.max(1, Math.round(slot.height * scale));
    slot.el.style.width = `${width}px`;
    slot.el.style.height = `${height}px`;
    slot.el.style.setProperty("--total-scale-factor", String(scale));
    slot.canvas.style.width = `${width}px`;
    slot.canvas.style.height = `${height}px`;
  }

  private canvasDpr(): number {
    const dpr = this.ownerWindow.devicePixelRatio || 1;
    return clamp(dpr, 1, 2);
  }

  private enqueuePaint(slot: PageSlot): void {
    if (this.destroyed) return;
    if (slot.paintedScale === this.scale || slot.paintPromise) return;
    if (slot.queued) return;
    slot.queued = true;
    this.paintQueue.push(slot);
    this.pumpQueue();
  }

  private pumpQueue(): void {
    while (this.activePaints < MAX_PARALLEL_PAINTS && this.paintQueue.length > 0) {
      const slot = this.paintQueue.shift();
      if (!slot) return;
      slot.queued = false;
      this.activePaints += 1;
      void this.paintPage(slot).finally(() => {
        this.activePaints -= 1;
        this.pumpQueue();
      });
    }
  }

  private paintPage(slot: PageSlot): Promise<void> {
    if (slot.paintPromise) return slot.paintPromise;
    if (this.destroyed) return Promise.resolve();
    if (slot.paintedScale === this.scale) return Promise.resolve();

    const promise = this.paintPageNow(slot).finally(() => {
      if (slot.paintPromise === promise) slot.paintPromise = null;
    });
    slot.paintPromise = promise;
    return promise;
  }

  private async paintPageNow(slot: PageSlot): Promise<void> {
    const token = ++slot.token;
    const scale = this.scale;
    try {
      slot.renderTask?.cancel();
      slot.renderTask = null;

      const page = await this.doc.getPage(slot.num);
      if (this.destroyed || token !== slot.token || scale !== this.scale) return;

      if (!slot.hasNativeSize) {
        const native = page.getViewport({ scale: 1 });
        slot.width = native.width || this.baseWidth;
        slot.height = native.height || this.baseHeight;
        slot.hasNativeSize = true;
      }
      const viewport: PageViewport = page.getViewport({ scale });
      this.applyShellSize(slot, scale);

      const dpr = this.canvasDpr();
      const backingWidth = Math.max(1, Math.floor(viewport.width * dpr));
      const backingHeight = Math.max(1, Math.floor(viewport.height * dpr));
      if (slot.canvas.width !== backingWidth) slot.canvas.width = backingWidth;
      if (slot.canvas.height !== backingHeight) slot.canvas.height = backingHeight;

      const task = page.render({
        canvas: slot.canvas,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      });
      slot.renderTask = task;
      await task.promise;
      if (this.destroyed || token !== slot.token || scale !== this.scale) return;
      slot.renderTask = null;

      const content = await this.getTextContent(slot.num);
      if (this.destroyed || token !== slot.token || scale !== this.scale) return;

      if (slot.textLayer) {
        slot.textLayer.cancel();
        slot.textLayer = null;
      }
      slot.textLayerEl.replaceChildren();
      const layer = createTextLayerHandle({
        textContentSource: content,
        container: slot.textLayerEl,
        viewport,
      });
      slot.textLayer = layer;
      try {
        await layer.promise;
      } catch (error) {
        if (!isCancelled(error)) throw error;
        return;
      }
      if (this.destroyed || token !== slot.token) return;

      slot.paintedScale = scale;
      slot.skeleton.remove();
    } catch (error) {
      if (isCancelled(error) || this.destroyed || token !== slot.token) return;
      this.callbacks.onError?.(toError(error));
    }
  }

  private getTextContent(pageNumber: number): Promise<PdfTextContent> {
    let pending = this.textContentCache.get(pageNumber);
    if (!pending) {
      pending = this.doc.getPage(pageNumber).then((page) => page.getTextContent());
      this.textContentCache.set(pageNumber, pending);
    }
    return pending;
  }

  private async readTitle(): Promise<string | null> {
    try {
      const { info } = await this.doc.getMetadata();
      const title = (info as { Title?: unknown } | null)?.Title;
      if (typeof title === "string" && title.trim()) return title.trim();
    } catch {
      /* metadata is optional */
    }
    return null;
  }

  /* ---------------------------------------------------------------------- */
  /* Layout / zoom / scroll                                                  */
  /* ---------------------------------------------------------------------- */

  private relayout(): void {
    const anchor = this.slots[this.getCurrentPage() - 1] ?? null;
    const beforeTop = anchor ? anchor.el.getBoundingClientRect().top : 0;

    this.scale = this.fitScale * this.zoomFactor;
    this.paintQueue = [];
    for (const slot of this.slots) {
      slot.token += 1;
      slot.paintedScale = 0;
      slot.queued = false;
      slot.renderTask?.cancel();
      slot.renderTask = null;
      slot.paintPromise = null;
      slot.textLayer?.cancel();
      slot.textLayer = null;
      slot.textLayerEl.replaceChildren();
      this.applyShellSize(slot);
    }

    if (anchor) {
      const afterTop = anchor.el.getBoundingClientRect().top;
      this.scrollEl.scrollTop = Math.max(
        0,
        this.scrollEl.scrollTop + (afterTop - beforeTop),
      );
    }
  }

  private visibleSlots(margin: number): PageSlot[] {
    if (!this.rendered) return [];
    const scrollerRect = this.scrollEl.getBoundingClientRect();
    return this.slots.filter((slot) => {
      const rect = slot.el.getBoundingClientRect();
      return (
        rect.bottom >= scrollerRect.top - margin &&
        rect.top <= scrollerRect.bottom + margin
      );
    });
  }

  private repaintVisible(): void {
    const current = this.getCurrentPage();
    for (let page = current - 1; page <= current + 1; page++) {
      const slot = this.slots[page - 1];
      if (slot) this.enqueuePaint(slot);
    }
    for (const slot of this.visibleSlots(PAGE_MARGIN)) {
      this.enqueuePaint(slot);
    }
  }

  private scheduleResize(): void {
    if (this.resizeTimer !== null) this.ownerWindow.clearTimeout(this.resizeTimer);
    this.resizeTimer = this.ownerWindow.setTimeout(() => {
      this.resizeTimer = null;
      this.handleResize();
    }, 140);
  }

  private handleResize(): void {
    if (!this.rendered || this.destroyed) return;
    const previousFit = this.fitScale;
    this.fitScale = this.computeFitScale();
    if (Math.abs(this.fitScale - previousFit) / Math.max(previousFit, 0.0001) > 0.005) {
      if (this.zoomFactor === 1) {
        this.relayout();
        this.repaintVisible();
      } else {
        this.updateViewportState(true);
      }
    } else {
      this.updateViewportState(true);
    }
  }

  private applyPendingScroll(): void {
    const pending = this.pendingScroll;
    this.pendingScroll = undefined;
    if (pending === undefined) {
      this.updateViewportState(true);
      return;
    }
    if (pending > 0) {
      const max = Math.max(0, this.scrollEl.scrollHeight - this.scrollEl.clientHeight);
      this.scrollEl.scrollTop = Math.min(pending, max);
    } else if (this.lastPage > 1) {
      this.goToPage(this.lastPage);
      return;
    }
    this.updateViewportState(true);
  }

  private updateViewportState(force = false): void {
    if (!this.rendered || this.destroyed || this.slots.length === 0) return;

    const ratio = this.getScrollRatio();
    if (force || Math.abs(ratio - this.lastProgress) > 0.001) {
      this.lastProgress = ratio;
      this.callbacks.onProgress(ratio);
    }

    const scrollerRect = this.scrollEl.getBoundingClientRect();
    const centerY = scrollerRect.top + scrollerRect.height / 2;
    let best: PageSlot | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const slot of this.slots) {
      const rect = slot.el.getBoundingClientRect();
      const distance = Math.abs(rect.top + rect.height / 2 - centerY);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = slot;
      }
    }

    const page = best ? best.num : 1;
    if (page !== this.currentPage) {
      this.currentPage = page;
      this.lastPage = page;
      this.callbacks.onPageChange(page);
      for (let nearby = page - 1; nearby <= page + 1; nearby++) {
        const slot = this.slots[nearby - 1];
        if (slot) this.enqueuePaint(slot);
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Selection                                                               */
  /* ---------------------------------------------------------------------- */

  private scheduleSelectionEmit(): void {
    if (this.destroyed) return;
    if (this.selectionTimer !== null) this.ownerWindow.clearTimeout(this.selectionTimer);
    this.selectionTimer = this.ownerWindow.setTimeout(() => {
      this.selectionTimer = null;
      this.emitSelection();
    }, 70);
  }

  private pageForNode(node: Node | null): number | undefined {
    const element =
      node && node.nodeType === Node.ELEMENT_NODE
        ? (node as Element)
        : node?.parentElement ?? null;
    const pageEl = element?.closest<HTMLElement>(".pl-page");
    if (!pageEl) return undefined;
    const page = Number(pageEl.dataset.page);
    return Number.isFinite(page) ? page : undefined;
  }

  private emitSelection(): void {
    if (this.destroyed) return;

    let payload: { text: string; rect: DOMRect; page?: number } | null = null;
    const selection = this.ownerWindow.getSelection();
    if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
      const range = selection.getRangeAt(0);
      const inside =
        this.pagesEl.contains(range.commonAncestorContainer) ||
        (!!selection.anchorNode && this.pagesEl.contains(selection.anchorNode));
      if (inside) {
        const text = normalizeSelectionText(selection.toString());
        if (text) {
          let rect = range.getBoundingClientRect();
          if ((!rect || (rect.width === 0 && rect.height === 0)) && range.getClientRects().length > 0) {
            rect = range.getClientRects()[0];
          }
          if (rect && (rect.width > 0 || rect.height > 0)) {
            payload = {
              text,
              rect,
              page: this.pageForNode(selection.anchorNode ?? range.startContainer),
            };
          }
        }
      }
    }

    const key = payload
      ? `${payload.page ?? 0}|${payload.text.length}|${Math.round(payload.rect.left)},${Math.round(
          payload.rect.top,
        )},${Math.round(payload.rect.width)},${Math.round(payload.rect.height)}`
      : null;
    if (key === this.lastSelectionKey) return;
    this.lastSelectionKey = key;
    this.callbacks.onSelectionChange(payload);
  }
}
