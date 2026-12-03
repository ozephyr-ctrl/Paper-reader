import {
  ItemView,
  MarkdownRenderer,
  Notice,
  TFile,
  WorkspaceLeaf,
  setIcon,
} from "obsidian";
import type { ViewStateResult } from "obsidian";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type PaperLensPlugin from "../main";
import { PdfViewer, loadPdfDocument } from "../pdf/engine";
import type { PdfMeta, PdfOutlineEntry } from "../pdf/engine";
import { documentKindFor } from "../types";
import type {
  DocumentKind,
  PdfHighlight,
  PdfHighlightRect,
  SelectionInfo,
} from "../types";
import { ChatPanel, type ChatHost } from "./ChatPanel";
import { SelectionPopover } from "./SelectionPopover";
import {
  toggleMarkdownHighlight,
  type MarkdownHighlightStatus,
} from "./markdown-highlight";
import {
  normalizeHeadingLabel,
  parseMarkdownHeadings,
  type OutlineHeading,
} from "./outline";

export const VIEW_TYPE_PAPER_LENS = "paper-lens-reader";

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.5;
const ZOOM_STEP = 1.15;

const CHAT_MIN_PERCENT = 0;
const CHAT_MAX_PERCENT = 100;
const CHAT_DEFAULT_PERCENT = 30;
const CHAT_KEYBOARD_STEP = 5;
/** Below this window width the drawer is an overlay owned by CSS. */
const CHAT_NARROW_BREAKPOINT = 900;

/**
 * Re-apply schedule for the Markdown offset after `openMarkdown` empties the
 * sizer. The first pass runs on a double rAF (the re-render's first layout);
 * the timers cover images, embeds and MathJax that grow `scrollHeight` later.
 * `MARKDOWN_RESTORE_BUDGET` is a hard stop so a user scroll right after the
 * re-render is never pulled back indefinitely.
 */
const MARKDOWN_RESTORE_DELAYS = [140, 420] as const;
const MARKDOWN_RESTORE_BUDGET = 900;

/** A heading counts as "current" once it crosses this line from the top. */
const MARKDOWN_OUTLINE_OFFSET = 80;
/** Gap left above a heading after an outline jump. */
const MARKDOWN_OUTLINE_ANCHOR = 12;

export class ReaderView extends ItemView {
  private readonly plugin: PaperLensPlugin;

  private rootEl!: HTMLElement;
  private toolbarEl!: HTMLElement;
  private bodyEl!: HTMLElement;
  private documentEl!: HTMLElement;
  private pagesEl!: HTMLElement;
  private markdownEl!: HTMLElement;
  private markdownSizerEl!: HTMLElement;
  private docChipEl!: HTMLElement;
  private progressBar!: HTMLElement;
  // Do not name these `titleEl` / `title`: Obsidian's View has runtime fields
  // with those names (the leaf header), and ES2022 class fields would shadow
  // them before View.load() runs. That made both PDF and Markdown views fail.
  private paperTitleEl!: HTMLElement;
  private pageInput!: HTMLInputElement;
  private pageTotalEl!: HTMLElement;
  private zoomLabelEl!: HTMLElement;
  private chatEl!: HTMLElement;
  private chatResizerEl!: HTMLElement;
  private chatToggleBtn!: HTMLButtonElement;
  private outlineEl!: HTMLElement;
  private outlineNavEl!: HTMLElement;
  private outlineListEl!: HTMLElement;
  private outlineEmptyEl!: HTMLElement;
  private outlineToggleBtn!: HTMLButtonElement;
  private welcomeEl!: HTMLElement;
  private popoverEl!: HTMLElement;

  private readonly chatDomId = `paper-lens-chat-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  private readonly outlineDomId = `paper-lens-outline-${Math.random()
    .toString(36)
    .slice(2, 8)}`;

  private shellReady = false;
  private desiredFilePath: string | null | undefined = undefined;
  private file: TFile | null = null;
  private fileKind: DocumentKind | null = null;
  private doc: PDFDocumentProxy | null = null;
  private viewer: PdfViewer | null = null;
  private chat: ChatPanel | null = null;
  private popover: SelectionPopover | null = null;

  private loadToken = 0;
  private documentTitle = "";
  private pageCount = 0;  private currentPage = 1;
  private zoom = 1;
  private paperText: string | null = null;
  private markdownText: string | null = null;
  private pdfHighlights: PdfHighlight[] = [];
  private markdownSelectionTimer: number | null = null;
  private markdownRestoreTimers: number[] = [];
  /**
   * True while `openMarkdown` has emptied (or is re-rendering) the sizer. The
   * scroll listener must not persist the transient `scrollTop = 0` that the
   * emptied surface reports.
   */
  private markdownRelayout = false;
  private chatOpen = true;
  private engineErrorNotified = false;
  private lastEngineNoticeAt = 0;

  /** Which surface the current outline rows navigate. Null when empty. */
  private outlineDocKind: DocumentKind | null = null;
  /** Rendered `h1..h6` elements, aligned by heading index (null if unmatched). */
  private markdownHeadingEls: Array<HTMLElement | null> = [];
  private outlineItemEls: HTMLElement[] = [];
  private outlineActiveIndex = -1;

  private scrollRaf: number | null = null;
  private chatResizeTimer: number | null = null;

  private isResizingChat = false;
  private chatResizeStartX = 0;
  private chatResizeStartPercent = CHAT_DEFAULT_PERCENT;
  private chatResizeBodyWidth = 0;
  private chatResizeCurrentPercent = CHAT_DEFAULT_PERCENT;

  constructor(leaf: WorkspaceLeaf, plugin: PaperLensPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_PAPER_LENS;
  }

  getDisplayText(): string {
    return this.file?.basename || this.documentTitle || "PaperLens";
  }

  getIcon(): string {
    return "book-open";
  }

  /** True once a PDF or Markdown document is loaded (not the welcome state). */
  hasDocument(): boolean {
    return this.file !== null;
  }

  getState(): Record<string, unknown> {
    return { file: this.file?.path ?? this.desiredFilePath ?? null };
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const raw = state as { file?: unknown } | null;
    const filePath =
      raw && typeof raw.file === "string" && raw.file.length > 0
        ? raw.file
        : null;

    this.desiredFilePath = filePath;
    result.history = false;

    if (this.shellReady) {
      void this.applyDesiredFile();
    }

    await super.setState(state, result);
  }

  protected async onOpen(): Promise<void> {
    await super.onOpen();

    this.contentEl.empty();
    this.contentEl.addClass("paper-lens-view");
    this.buildShell();
    this.shellReady = true;

    if (this.desiredFilePath !== undefined) {
      void this.applyDesiredFile();
    } else {
      this.showWelcome();
    }
  }

  protected async onClose(): Promise<void> {
    this.loadToken += 1;
    this.clearMarkdownSelectionTimer();
    this.clearMarkdownRestoreTimers();
    this.resetMarkdownSurface();
    this.disposeViewerAndDoc();
    this.popover?.destroy();
    this.popover = null;
    this.chat?.destroy();
    this.chat = null;
    this.cancelScrollRaf();
    this.clearChatResizeTimer();
    this.contentEl.empty();
    this.shellReady = false;
    await super.onClose();
  }

  /* ---------------------------------------------------------------------- */
  /* Shell                                                                   */
  /* ---------------------------------------------------------------------- */

  private buildShell(): void {
    const doc = this.contentEl.doc;

    const root = this.contentEl.createDiv({ cls: "pl-reader" });
    root.dataset.chatOpen = "true";
    // The logic lane owns persistence; the shell starts open so a document is
    // never gated behind a setting that has not loaded yet.
    root.dataset.outline = "open";
    this.rootEl = root;

    this.buildToolbar(root);
    this.buildBody(root);
    this.buildWelcome(root);

    const popoverEl = root.createDiv({ cls: "pl-popover" });
    popoverEl.hidden = true;
    this.popoverEl = popoverEl;

    this.chat = new ChatPanel(
      this.app,
      this.plugin,
      this.chatEl,
      this.createChatHost(),
      this,
    );

    this.popover = new SelectionPopover({
      plugin: this.plugin,
      rootEl: root,
      popoverEl,
      getDocumentEl: () => this.documentEl,
      onAskAI: (text, page) => {
        this.chat?.quote(text, page);
        this.setChatOpen(true);
        this.chat?.focusInput();
      },
      onHighlight: (text, page) => this.applyHighlight(text, page),
      openSettings: () => this.plugin.openSettings(),
    });

    this.registerDomEvent(this.documentEl, "scroll", this.handleScroll, {
      passive: true,
    });
    this.registerDomEvent(this.documentEl, "mousedown", () => {
      this.documentEl.focus({ preventScroll: true });
    });
    this.registerDomEvent(this.documentEl, "mouseup", this.handleMarkdownMouseUp);
    this.registerDomEvent(
      doc,
      "selectionchange",
      this.handleMarkdownSelectionChange,
    );
    this.registerDomEvent(this.markdownEl, "click", this.handleMarkdownClick);
    this.registerDomEvent(root, "keydown", this.handleKeyDown);
    this.registerDomEvent(doc, "mousedown", this.handleOutsideMouseDown, true);
    this.registerDomEvent(this.contentEl.win, "resize", () => {
      this.popover?.refreshFromSelection();
      this.applyChatWidth();
    });

    this.registerDomEvent(
      this.chatResizerEl,
      "pointerdown",
      this.handleChatResizeStart,
    );
    this.registerDomEvent(
      this.contentEl.win,
      "pointermove",
      this.handleChatResizeMove,
    );
    this.registerDomEvent(
      this.contentEl.win,
      "pointerup",
      this.handleChatResizeEnd,
    );
    this.registerDomEvent(
      this.contentEl.win,
      "pointercancel",
      this.handleChatResizeEnd,
    );
    this.registerDomEvent(
      this.chatResizerEl,
      "keydown",
      this.handleChatResizerKeyDown,
    );
    this.registerDomEvent(
      this.chatResizerEl,
      "dblclick",
      this.handleChatResizerDoubleClick,
    );

    this.registerDomEvent(this.welcomeEl, "dragover", this.handleDragOver);
    this.registerDomEvent(this.welcomeEl, "dragenter", this.handleDragOver);
    this.registerDomEvent(this.welcomeEl, "dragleave", this.handleDragLeave);
    this.registerDomEvent(this.welcomeEl, "drop", this.handleDrop);

    this.pageInput.addEventListener("blur", () => {
      const value = Number.parseInt(this.pageInput.value, 10);
      if (!Number.isFinite(value) || value < 1 || value > this.pageCount) {
        this.pageInput.value = String(this.currentPage);
      }
    });

    const win = this.contentEl.win;
    this.chatOpen = win.innerWidth > 900;
    this.setChatOpen(this.chatOpen);
    this.applyChatWidth();

    this.registerDomEvent(
      this.outlineToggleBtn,
      "click",
      this.handleOutlineToggle,
    );
    // Apply the persisted state without writing it back.
    this.setOutlineOpen(this.plugin.settings.outlineOpen, false);
  }

  private buildToolbar(root: HTMLElement): void {
    const toolbar = root.createEl("header", { cls: "pl-toolbar" });
    this.toolbarEl = toolbar;

    const left = toolbar.createDiv({ cls: "pl-toolbar__left" });
    const back = iconButton(left, "arrow-left", "返回书库");
    back.addEventListener("click", () => this.showWelcome());

    // Visual hook only: the outline lane wires the click and the open state.
    const outlineToggle = iconButton(left, "list", "大纲");
    outlineToggle.classList.add("pl-outline-toggle", "is-active");
    outlineToggle.setAttribute("aria-controls", this.outlineDomId);
    outlineToggle.setAttribute("aria-expanded", "true");
    this.outlineToggleBtn = outlineToggle;

    const titleblock = left.createDiv({ cls: "pl-titleblock" });
    titleblock.createSpan({ cls: "pl-eyebrow", text: "PaperLens" });
    this.paperTitleEl = titleblock.createEl("h1", {
      cls: "pl-title",
      text: "PaperLens",
    });

    const center = toolbar.createDiv({ cls: "pl-toolbar__center" });
    this.docChipEl = center.createSpan({ cls: "pl-doc-chip" });
    this.docChipEl.hidden = true;
    const indicator = center.createDiv({ cls: "pl-page-indicator" });
    const prev = iconButton(indicator, "chevron-left", "上一页");
    prev.addEventListener("click", () => this.goToPage(this.currentPage - 1));

    this.pageInput = indicator.createEl("input", { cls: "pl-page-input" });
    this.pageInput.type = "text";
    this.pageInput.inputMode = "numeric";
    this.pageInput.value = "1";
    this.pageInput.placeholder = "—";
    this.pageInput.setAttribute("aria-label", "跳转到页码");
    this.pageInput.addEventListener("focus", () => this.pageInput.select());

    this.pageTotalEl = indicator.createSpan({
      cls: "pl-page-total",
      text: "/ —",
    });

    const next = iconButton(indicator, "chevron-right", "下一页");
    next.addEventListener("click", () => this.goToPage(this.currentPage + 1));

    const right = toolbar.createDiv({ cls: "pl-toolbar__right" });
    const zoomGroup = right.createDiv({ cls: "pl-zoom" });
    const zoomOut = iconButton(zoomGroup, "minus", "缩小");
    zoomOut.addEventListener("click", () => this.zoomBy(1 / ZOOM_STEP));

    this.zoomLabelEl = zoomGroup.createSpan({
      cls: "pl-zoom-label",
      text: "100%",
    });

    const zoomIn = iconButton(zoomGroup, "plus", "放大");
    zoomIn.addEventListener("click", () => this.zoomBy(ZOOM_STEP));

    right.createSpan({ cls: "pl-toolbar__divider" });

    const fit = iconButton(right, "maximize", "适合宽度");
    fit.classList.add("pl-fit-btn");
    fit.addEventListener("click", () => {
      void this.setZoom(1);
    });

    this.chatToggleBtn = iconButton(right, "panel-right", "论文对话");
    this.chatToggleBtn.setAttribute("aria-controls", this.chatDomId);
    this.chatToggleBtn.addEventListener("click", () =>
      this.setChatOpen(!this.chatOpen),
    );
    right.appendChild(this.chatToggleBtn);
  }

  private buildBody(root: HTMLElement): void {
    const body = root.createDiv({ cls: "pl-body" });
    this.bodyEl = body;

    this.buildOutline(body);

    const documentEl = body.createDiv({ cls: "pl-document" });
    documentEl.tabIndex = 0;
    documentEl.setAttribute("aria-label", "PDF 文档");
    this.documentEl = documentEl;

    const progress = documentEl.createDiv({ cls: "pl-progress" });
    progress.setAttribute("aria-hidden", "true");
    this.progressBar = progress.createDiv({ cls: "pl-progress__bar" });
    this.progressBar.style.removeProperty("width");

    this.pagesEl = documentEl.createDiv({ cls: "pl-pages" });

    this.markdownEl = documentEl.createEl("article", {
      cls: "pl-markdown markdown-preview-view markdown-rendered",
    });
    this.markdownSizerEl = this.markdownEl.createDiv({
      cls: "markdown-preview-sizer markdown-preview-section",
    });
    this.markdownEl.hidden = true;

    this.chatEl = body.createEl("aside", {
      cls: "pl-chat",
      attr: { "aria-label": "论文对话" },
    });
    this.chatEl.id = this.chatDomId;
    this.chatEl.dataset.open = "true";

    const resizer = body.createDiv({ cls: "pl-chat-resizer" });
    resizer.setAttribute("role", "separator");
    resizer.setAttribute("aria-orientation", "vertical");
    resizer.setAttribute("aria-label", "调整对话栏宽度");
    resizer.setAttribute("aria-valuemin", String(CHAT_MIN_PERCENT));
    resizer.setAttribute("aria-valuemax", String(CHAT_MAX_PERCENT));
    resizer.setAttribute("aria-valuenow", String(CHAT_DEFAULT_PERCENT));
    resizer.tabIndex = 0;
    this.chatResizerEl = resizer;
  }

  /**
   * The quiet document index. Structure only: the outline lane fills
   * `.pl-outline__list` with `<li data-level data-index data-page>` rows and
   * toggles `.is-active`. Open/closed is expressed twice on purpose: the root
   * `data-outline` drives the layout shift, the aside's `data-open` lets the
   * component style itself when embedded elsewhere.
   */
  private buildOutline(body: HTMLElement): void {
    const outline = body.createEl("aside", {
      cls: "pl-outline",
      attr: { "aria-label": "文档大纲" },
    });
    outline.id = this.outlineDomId;
    outline.dataset.open = "true";
    this.outlineEl = outline;

    const head = outline.createDiv({ cls: "pl-outline__head" });
    head.createSpan({ cls: "pl-outline__title", text: "大纲" });

    const nav = outline.createEl("nav", {
      cls: "pl-outline__nav",
      attr: { "aria-label": "文档大纲" },
    });
    nav.tabIndex = 0;
    this.outlineNavEl = nav;

    this.outlineListEl = nav.createEl("ul", { cls: "pl-outline__list" });

    const empty = nav.createEl("p", {
      cls: "pl-outline__empty",
      text: "此文档没有大纲",
    });
    empty.hidden = true;
    this.outlineEmptyEl = empty;
  }

  private buildWelcome(root: HTMLElement): void {
    this.welcomeEl = root.createDiv({ cls: "pl-welcome" });
    this.welcomeEl.hidden = true;
  }

  /* ---------------------------------------------------------------------- */
  /* Welcome                                                                 */
  /* ---------------------------------------------------------------------- */

  private showWelcome(): void {
    this.loadToken += 1;
    this.clearMarkdownSelectionTimer();
    this.clearMarkdownRestoreTimers();
    this.resetMarkdownSurface();
    this.clearOutline();
    this.disposeViewerAndDoc();
    this.popover?.hide();
    this.file = null;
    this.fileKind = null;
    this.markdownText = null;
    this.desiredFilePath = null;
    this.documentTitle = "";
    this.pageCount = 0;
    this.currentPage = 1;
    this.paperText = null;
    this.pdfHighlights = [];
    if (this.rootEl) {
      this.rootEl.classList.remove("is-markdown");
      this.rootEl.removeAttribute("data-kind");
    }
    if (this.docChipEl) {
      this.docChipEl.empty();
      this.docChipEl.hidden = true;
    }
    this.chat?.setFile(null, []);
    this.chat?.setPageCount(0);
    this.chat?.setCurrentPage(1);

    this.pagesEl?.replaceChildren();
    if (this.progressBar) this.progressBar.style.removeProperty("width");
    if (this.toolbarEl) this.toolbarEl.hidden = true;
    if (this.bodyEl) this.bodyEl.hidden = true;
    if (this.welcomeEl) this.welcomeEl.hidden = false;
    if (this.rootEl) this.rootEl.dataset.chatOpen = "false";

    this.renderWelcome();
  }

  private renderWelcome(): void {
    this.welcomeEl.empty();

    const inner = this.welcomeEl.createDiv({ cls: "pl-welcome__inner" });

    const mark = inner.createDiv({ cls: "pl-welcome__mark" });
    mark.setAttribute("aria-hidden", "true");
    mark.createSpan();
    mark.createSpan();
    mark.createSpan();

    inner.createSpan({ cls: "pl-eyebrow", text: "PaperLens" });
    inner.createEl("h1", { text: "打开一篇论文或笔记" });
    inner.createEl("p", {
      cls: "pl-welcome__lede",
      text: "本地阅读 PDF 与 Markdown，不离开书库。选中一段就地翻译，或把它带进对话里接着问。",
    });

    const actions = inner.createDiv({ cls: "pl-welcome__picker" });
    const actionRow = actions.createDiv({ cls: "pl-welcome__actions" });
    const openBtn = actionRow.createEl("button", {
      cls: "pl-btn pl-btn--primary",
    });
    openBtn.type = "button";
    setIcon(openBtn.createSpan(), "file-text");
    openBtn.createSpan({ text: "打开文件" });
    openBtn.addEventListener("click", () => this.plugin.openDocumentPicker());

    actions.createEl("p", {
      cls: "pl-welcome__drop",
      text: "支持 PDF 与 Markdown，也可以直接拖进这个窗口",
    });

    const recent = inner.createDiv({ cls: "pl-recent" });
    const head = recent.createDiv({ cls: "pl-recent__head" });
    head.createSpan({ cls: "pl-recent__title", text: "最近打开" });
    const all = head.createEl("button", {
      cls: "pl-recent__all",
      text: "全部文件",
    });
    all.type = "button";
    all.addEventListener("click", () => this.plugin.openDocumentPicker());

    const items = this.plugin.getRecentPapers(4);
    if (items.length === 0) {
      recent.createDiv({
        cls: "pl-recent__empty",
        text: "还没有打开过论文或笔记",
      });
    } else {
      for (const item of items) {
        const markdown = documentKindFor(item.file) === "markdown";
        const row = recent.createEl("button", { cls: "pl-recent__row" });
        row.type = "button";
        row.title = item.file.path;
        const icon = row.createSpan({ cls: "pl-recent__icon" });
        if (markdown) icon.classList.add("is-note");
        setIcon(icon, "file-text");
        row.createSpan({
          cls: "pl-recent__name",
          text: item.file.basename,
        });
        const metaParts: string[] = [];
        if (markdown) {
          metaParts.push("笔记");
        } else {
          const folder = item.file.parent?.path ?? "";
          if (folder && folder !== "/") metaParts.push(folder);
          metaParts.push(`第 ${item.session.lastPage} 页`);
        }
        metaParts.push(relativeDate(item.session.updatedAt));
        row.createSpan({
          cls: "pl-recent__meta",
          text: metaParts.filter(Boolean).join(" · "),
        });
        row.addEventListener("click", () => {
          this.desiredFilePath = item.file.path;
          void this.openFile(item.file);
        });
      }
    }

    const tips = inner.createDiv({ cls: "pl-tips" });
    const tipTexts = [
      "选中文字，点「翻译」就地读，点「问 AI」带进对话。",
      "对话默认读整篇文档，PDF 可在左下角收窄到当前页。",
      "解析在本机完成，只有提问会离开书库。",
    ];
    tipTexts.forEach((text, index) => {
      const tip = tips.createDiv({ cls: "pl-tip" });
      tip.createSpan({
        cls: "pl-tip__n",
        text: String(index + 1).padStart(2, "0"),
      });
      tip.createSpan({ text });
    });

  }

  private handleDragOver = (event: DragEvent): void => {
    if (!event.dataTransfer) return;
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    this.welcomeEl.classList.add("is-dragover");
  };

  private handleDragLeave = (event: DragEvent): void => {
    const next = event.relatedTarget as Node | null;
    if (next && this.welcomeEl.contains(next)) return;
    this.welcomeEl.classList.remove("is-dragover");
  };

  private handleDrop = (event: DragEvent): void => {
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    event.preventDefault();
    event.stopPropagation();
    this.welcomeEl.classList.remove("is-dragover");
    void this.importDroppedFile(file);
  };

  private async importDroppedFile(file: File): Promise<void> {
    const kind = /\.pdf$/i.test(file.name)
      ? "pdf"
      : /\.(?:md|markdown)$/i.test(file.name)
        ? "markdown"
        : null;
    if (!kind) {
      new Notice("请拖入 PDF 或 Markdown 文件。");
      return;
    }
    try {
      const base =
        sanitizeFileName(
          file.name.replace(/\.(?:pdf|md|markdown)$/i, ""),
        ) || (kind === "pdf" ? "论文" : "笔记");
      const extension = kind === "pdf" ? "pdf" : "md";
      let name = `${base}.${extension}`;
      let index = 1;
      while (this.app.vault.getFileByPath(name) && index < 1000) {
        name = `${base} ${index}.${extension}`;
        index += 1;
      }
      const created =
        kind === "markdown"
          ? await this.app.vault.create(name, await file.text())
          : await this.app.vault.createBinary(name, await file.arrayBuffer());
      this.desiredFilePath = created.path;
      await this.openFile(created);
    } catch (error) {
      console.error("PaperLens: failed to import dropped file", error);
      new Notice("无法导入这个文件。");
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Loading                                                                 */
  /* ---------------------------------------------------------------------- */

  private async applyDesiredFile(): Promise<void> {
    const path = this.desiredFilePath;
    if (!path) {
      this.showWelcome();
      return;
    }
    if (this.file?.path === path) {
      if (this.fileKind === "markdown" && this.markdownText !== null) return;
      if (this.fileKind === "pdf" && this.viewer) return;
    }

    const abstract = this.app.vault.getAbstractFileByPath(path);
    if (!(abstract instanceof TFile) || !documentKindFor(abstract)) {
      new Notice("找不到这个文件。");
      this.showWelcome();
      return;
    }
    await this.openFile(abstract);
  }

  private async openFile(file: TFile): Promise<void> {
    const kind = documentKindFor(file) ?? "pdf";
    const token = ++this.loadToken;

    this.disposeViewerAndDoc();
    this.popover?.hide();
    this.clearMarkdownSelectionTimer();
    this.clearMarkdownRestoreTimers();
    this.resetMarkdownSurface();
    this.clearOutline();

    this.file = file;
    this.fileKind = kind;
    this.desiredFilePath = file.path;
    this.documentTitle = file.basename;
    this.pageCount = 0;
    this.currentPage = 1;
    this.zoom = 1;
    this.paperText = null;
    this.markdownText = null;
    this.engineErrorNotified = false;
    this.lastEngineNoticeAt = 0;

    this.applyDocumentMode(kind);

    this.toolbarEl.hidden = false;
    this.bodyEl.hidden = false;
    this.welcomeEl.hidden = true;
    this.zoomLabelEl.textContent = "100%";
    this.pageTotalEl.textContent = "/ —";
    this.pageInput.value = "1";
    this.progressBar.style.removeProperty("width");
    this.setTitleText(file.basename);
    this.plugin.sessions.patch(file.path, { kind });

    const session = this.plugin.sessions.get(file.path);
    this.pdfHighlights = Array.isArray(session.highlights)
      ? session.highlights.slice()
      : [];
    this.chat?.setFile(file.path, session.messages);
    this.chat?.setDocumentKind(kind);
    this.chat?.setPageCount(0);
    this.chat?.setCurrentPage(1);
    this.setChatOpen(this.chatOpen);

    if (kind === "markdown") {
      await this.openMarkdown(file, token);
      return;
    }

    this.renderLoadingSkeleton();

    try {
      const buffer = await this.app.vault.readBinary(file);
      if (token !== this.loadToken) return;

      const doc = await loadPdfDocument(buffer);
      if (token !== this.loadToken) {
        void doc.destroy().catch(() => undefined);
        return;
      }
      this.doc = doc;

      const viewer = new PdfViewer(this.pagesEl, doc, {
        onReady: (meta) => this.handleReady(meta, file, token),
        onPageChange: (page) => this.handlePageChange(page, file, token),
        onSelectionChange: (selection) =>
          this.handleSelectionChange(selection, token),
        onProgress: (ratio) => this.handleProgress(ratio, token),
        onError: (error) => this.handleEngineError(error, token),
      });
      this.viewer = viewer;

      viewer.restoreScroll(session.scrollTop);
      if (!session.scrollTop && session.lastPage > 1) {
        viewer.goToPage(session.lastPage);
      }

      await viewer.render();
      if (token !== this.loadToken) return;

      this.renderPdfHighlights();
      await this.loadPdfOutline(token);
      if (token !== this.loadToken) return;
      this.zoom = viewer.getZoom();
      this.zoomLabelEl.textContent = `${Math.round(this.zoom * 100)}%`;
      void this.primePaperText(file, token);
    } catch (error) {
      if (token !== this.loadToken) return;
      console.error("PaperLens: failed to open PDF", error);
      if (!this.engineErrorNotified) {
        new Notice("无法读取这个 PDF，可能已加密或损坏。");
      }
      this.showWelcome();
    }
  }

  private async openMarkdown(
    file: TFile,
    token: number,
    restoreScrollTop?: number,
  ): Promise<void> {
    const session = this.plugin.sessions.get(file.path);
    // Capture the offset as a primitive *before* the sizer is emptied.
    // `empty()` collapses `scrollHeight`, which clamps `scrollTop` to 0; the
    // shared session object would otherwise be overwritten with that transient
    // 0 by the scroll listener and the restore below would read it back.
    const restoreTop =
      typeof restoreScrollTop === "number" && Number.isFinite(restoreScrollTop)
        ? restoreScrollTop
        : Number.isFinite(session.scrollTop)
          ? session.scrollTop
          : 0;
    this.markdownRelayout = true;
    this.markdownEl.hidden = false;
    this.markdownEl.removeAttribute("hidden");
    this.markdownSizerEl.empty();
    // The previous note's rows must never survive a re-render.
    this.clearOutline();
    const loading = this.markdownSizerEl.createDiv({
      cls: "pl-markdown__loading",
    });
    const dots = loading.createSpan({ cls: "pl-dots" });
    dots.setAttribute("aria-label", "正在载入");
    for (let i = 0; i < 3; i += 1) dots.createEl("i");
    loading.createEl("p", { text: "正在排版这篇笔记…" });

    let raw: string;
    try {
      raw = await this.app.vault.cachedRead(file);
      // cachedRead can be empty for an unindexed/just-created note; read the
      // file directly before deciding that the note itself is empty.
      if (!raw.trim() && file.stat.size > 0) {
        raw = await this.app.vault.read(file);
      }
    } catch (error) {
      if (token !== this.loadToken) return;
      console.error("PaperLens: failed to read Markdown note", error);
      new Notice("无法读取这篇笔记。");
      this.showWelcome();
      return;
    }
    if (token !== this.loadToken) return;

    this.markdownText = raw;
    this.paperText = raw;
    this.plugin.cachePaperText(file, raw);

    const split = splitFrontmatter(raw);
    let body = split.body;
    // If frontmatter detection ate the whole note, prefer the raw text over a
    // misleading "empty note" screen.
    if (
      !body.trim() &&
      raw.trim().length > 0 &&
      !/^(?:\uFEFF)?---[ \t]*\r?\n/.test(raw)
    ) {
      body = raw;
    }
    const title =
      split.title || firstMarkdownHeading(body) || file.basename;
    this.documentTitle = title;
    this.setTitleText(title);
    this.pageCount = 0;
    this.currentPage = 1;
    this.chat?.setPageCount(0);
    this.chat?.setCurrentPage(1);
    this.plugin.sessions.patch(file.path, {
      kind: "markdown",
      title,
      lastPage: 1,
      scrollTop: restoreTop,
    });

    if (!body.trim()) {
      loading.remove();
      const empty = this.markdownSizerEl.createDiv({
        cls: "pl-markdown__empty",
      });
      empty.createEl("h2", {
        cls: "pl-markdown__empty-title",
        text: "这篇笔记还是空的",
      });
      empty.createEl("p", {
        text: "在编辑器中写点什么，再回到这里阅读。",
      });
      const openBtn = empty.createEl("button", {
        cls: "pl-btn pl-btn--ghost",
        text: "打开文件",
      });
      openBtn.type = "button";
      openBtn.addEventListener("click", () => this.plugin.openDocumentPicker());
    } else {
      // Let the leaf become the active drawing surface before invoking the
      // reading renderer. Obsidian 1.14.x queues preview draws on activeWindow;
      // rendering while the tab is still hidden can leave a permanently blank
      // surface even though the promise resolves.
      await this.waitForViewPaint();
      if (token !== this.loadToken) return;
      await this.renderMarkdownBody(body, file, token);
      if (token !== this.loadToken) return;
      loading.remove();
    }

    this.renderMarkdownOutline(body);
    this.restoreMarkdownScroll(restoreTop, token);
    this.updateMarkdownProgress();
    this.popover?.hide();
  }

  private waitForViewPaint(): Promise<void> {
    const win = this.contentEl.win;
    return new Promise<void>((resolve) => {
      win.setTimeout(resolve, 16);
    });
  }

  /**
   * Render into Obsidian's native reading-view sizer and verify that the
   * queued preview draw actually produced nodes. On 1.14.x the renderer can
   * resolve without drawing while the leaf window is inactive. Retry on the
   * view's own window, then fall back to visible plain text so the pane can
   * never be silently blank.
   */
  private async renderMarkdownBody(
    body: string,
    file: TFile,
    token: number,
  ): Promise<void> {
    const sizer = this.markdownSizerEl;
    const win = this.contentEl.win;
    const render = () =>
      MarkdownRenderer.render(this.app, body, sizer, file.path, this);

    try {
      await render();
    } catch (error) {
      if (token !== this.loadToken) return;
      console.error("PaperLens: failed to render Markdown note", error);
      sizer.empty();
      sizer.createDiv({
        cls: "pl-markdown__empty",
        text: "这篇笔记无法渲染。",
      });
      return;
    }
    if (token !== this.loadToken) return;

    // The loading placeholder lives in the same sizer. Remove it before
    // deciding whether the renderer produced anything; otherwise its text would
    // make an empty render look successful.
    sizer
      .querySelectorAll<HTMLElement>(".pl-markdown__loading")
      .forEach((el) => el.remove());

    await new Promise<void>((resolve) => win.setTimeout(resolve, 0));
    if (token !== this.loadToken) return;

    if (!hasRenderedContent(sizer)) {
      console.warn(
        "PaperLens: MarkdownRenderer produced no reading-view nodes; retrying once",
      );
      await new Promise<void>((resolve) => win.setTimeout(resolve, 80));
      if (token !== this.loadToken) return;
      sizer.empty();
      try {
        await render();
      } catch (error) {
        console.error("PaperLens: Markdown retry failed", error);
      }
      await new Promise<void>((resolve) => win.setTimeout(resolve, 0));
    }

    if (token !== this.loadToken) return;
    if (!hasRenderedContent(sizer) && body.trim()) {
      console.warn(
        "PaperLens: MarkdownRenderer still empty; using plain-text fallback",
      );
      sizer.empty();
      const fallback = sizer.createDiv({ cls: "pl-markdown__fallback" });
      fallback.setText(body);
    }
  }

  /** Switch the document surface and toolbar affordances between PDF/Markdown. */
  private applyDocumentMode(kind: DocumentKind): void {
    const markdown = kind === "markdown";
    this.rootEl.classList.toggle("is-markdown", markdown);
    if (markdown) {
      this.rootEl.dataset.kind = "markdown";
    } else {
      this.rootEl.removeAttribute("data-kind");
    }
    this.pagesEl.hidden = markdown;
    this.markdownEl.hidden = !markdown;
    if (markdown) this.markdownEl.removeAttribute("hidden");
    this.docChipEl.empty();
    this.docChipEl.hidden = !markdown;
    if (markdown) {
      setIcon(this.docChipEl.createSpan(), "file-text");
      this.docChipEl.createSpan({ text: "Markdown" });
    }
    this.documentEl.setAttribute(
      "aria-label",
      markdown ? "Markdown 笔记" : "PDF 文档",
    );
  }

  private resetMarkdownSurface(): void {
    if (!this.markdownEl) return;
    this.markdownSizerEl?.empty();
    this.markdownEl.hidden = true;
  }

  private updateMarkdownProgress(): void {
    if (!this.progressBar || this.fileKind !== "markdown") return;
    const max = this.documentEl.scrollHeight - this.documentEl.clientHeight;
    const ratio = max > 0 ? this.documentEl.scrollTop / max : 0;
    const clamped = Math.max(0, Math.min(1, ratio));
    this.progressBar.style.setProperty(
      "width",
      `${Math.round(clamped * 100)}%`,
    );
  }

  /**
   * Re-assert the captured Markdown offset while the re-render settles.
   *
   * The offset is applied on a double rAF and on bounded timers, then the
   * schedule stops as soon as two consecutive passes report the same
   * `scrollHeight` (the renderer finished growing the page) or the budget runs
   * out. Clearing `markdownRelayout` at that point re-enables scroll
   * persistence, so a user scroll after the re-render is never pulled back.
   */
  private restoreMarkdownScroll(top: number, token: number): void {
    const win = this.contentEl.win;
    let lastHeight = -1;
    let stablePasses = 0;

    const pass = (): void => {
      if (token !== this.loadToken || this.fileKind !== "markdown") return;
      this.documentEl.scrollTop = top;
      this.updateMarkdownProgress();
      this.updateMarkdownOutlineActive();
      const height = this.documentEl.scrollHeight;
      stablePasses = height > 0 && height === lastHeight ? stablePasses + 1 : 0;
      lastHeight = height;
      if (stablePasses >= 2) this.markdownRelayout = false;
    };

    win.requestAnimationFrame(() => win.requestAnimationFrame(pass));
    for (const delay of MARKDOWN_RESTORE_DELAYS) {
      this.markdownRestoreTimers.push(
        win.setTimeout(() => {
          if (this.markdownRelayout) pass();
        }, delay),
      );
    }
    this.markdownRestoreTimers.push(
      win.setTimeout(() => {
        if (token === this.loadToken) this.markdownRelayout = false;
      }, MARKDOWN_RESTORE_BUDGET),
    );
  }

  private renderLoadingSkeleton(): void {
    this.pagesEl.replaceChildren();
    const page = this.pagesEl.createDiv({ cls: "pl-page" });
    const canvas = page.createEl("canvas");
    canvas.width = 612;
    canvas.height = 792;
    page.createDiv({ cls: "pl-page__skeleton" });
  }

  private handleReady(meta: PdfMeta, file: TFile, token: number): void {
    if (token !== this.loadToken || this.file?.path !== file.path) return;
    this.pageCount = meta.pageCount;
    this.currentPage = 1;
    this.pageTotalEl.textContent = `/ ${meta.pageCount}`;
    this.pageInput.value = "1";
    this.documentTitle = meta.title || file.basename;
    this.setTitleText(this.documentTitle);
    this.chat?.setPageCount(meta.pageCount);
    this.chat?.setCurrentPage(1);
    this.plugin.sessions.patch(file.path, { title: this.documentTitle });
  }

  private handlePageChange(page: number, file: TFile, token: number): void {
    if (token !== this.loadToken || this.file?.path !== file.path) return;
    this.currentPage = page;
    if (this.contentEl.doc.activeElement !== this.pageInput) {
      this.pageInput.value = String(page);
    }
    this.chat?.setCurrentPage(page);
    this.updatePdfOutlineActive(page);
    this.plugin.sessions.patch(file.path, {
      lastPage: page,
      scrollTop: this.viewer?.getScrollTop() ?? 0,
    });
  }

  private handleSelectionChange(
    selection: SelectionInfo | null,
    token: number,
  ): void {
    if (token !== this.loadToken) return;
    if (!selection) {
      // A click outside the popover closes it via the document mousedown
      // handler; clearing the selection while interacting with the popover
      // itself must not dismiss it.
      return;
    }
    this.popover?.show(selection);
  }

  private handleMarkdownMouseUp = (): void => {
    if (this.fileKind !== "markdown") return;
    this.scheduleMarkdownSelection();
  };

  private handleMarkdownSelectionChange = (): void => {
    if (this.fileKind !== "markdown") return;
    if (this.popover?.isMenuOpen) return;
    const doc = this.contentEl.doc;
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      this.clearMarkdownSelectionTimer();
      this.popover?.hide();
      return;
    }
    const anchor = selection.getRangeAt(0).commonAncestorContainer;
    // Never dismiss the popover while the user is selecting its own text.
    if (this.popoverEl?.contains(anchor)) return;
    this.scheduleMarkdownSelection();
  };

  private scheduleMarkdownSelection(): void {
    this.clearMarkdownSelectionTimer();
    const win = this.contentEl.win;
    this.markdownSelectionTimer = win.setTimeout(() => {
      this.markdownSelectionTimer = null;
      this.showMarkdownSelection();
    }, 80);
  }

  private showMarkdownSelection(): void {
    if (this.fileKind !== "markdown") return;
    if (this.popover?.isMenuOpen) return;
    const doc = this.contentEl.doc;
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      this.popover?.hide();
      return;
    }
    const range = selection.getRangeAt(0);
    const anchor = range.commonAncestorContainer;
    if (!this.markdownEl.contains(anchor) || this.popoverEl?.contains(anchor)) {
      this.popover?.hide();
      return;
    }
    const text = selection.toString().replace(/\s+/g, " ").trim();
    if (!text) {
      this.popover?.hide();
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      this.popover?.hide();
      return;
    }
    this.popover?.show({ text, rect });
  }

  private handleMarkdownClick = (event: MouseEvent): void => {
    if (this.fileKind !== "markdown") return;
    const target = event.target as HTMLElement | null;
    if (!target || this.popoverEl?.contains(target)) return;
    const link = target.closest<HTMLAnchorElement>("a");
    if (!link || !this.markdownEl.contains(link)) return;
    const href = link.getAttribute("data-href") ?? link.getAttribute("href");
    if (!href) return;
    event.preventDefault();
    if (href.startsWith("#")) return;
    if (/^https?:\/\//i.test(href)) {
      this.contentEl.win.open(href, "_blank");
      return;
    }
    void this.app.workspace.openLinkText(href, this.file?.path ?? "", false);
  };

  private handleProgress(ratio: number, token: number): void {
    if (token !== this.loadToken) return;
    const percent = Math.round(Math.max(0, Math.min(1, ratio)) * 100);
    this.progressBar.style.setProperty("width", `${percent}%`);
  }

  private handleEngineError(error: Error, token: number): void {
    if (token !== this.loadToken) return;
    console.error("PaperLens: PDF engine error", error);
    this.engineErrorNotified = true;
    const now = Date.now();
    if (now - this.lastEngineNoticeAt > 2000) {
      this.lastEngineNoticeAt = now;
      new Notice("这一页没能加载。");
    }
  }

  private async primePaperText(file: TFile, token: number): Promise<void> {
    try {
      const text = await this.plugin.getPaperText(file);
      if (token === this.loadToken && this.file?.path === file.path) {
        this.paperText = text;
      }
    } catch (error) {
      console.error("PaperLens: failed to extract paper text", error);
    }
  }

  private disposeViewerAndDoc(): void {
    if (this.viewer) {
      this.viewer.destroy();
      this.viewer = null;
    }
    if (this.doc) {
      const doc = this.doc;
      this.doc = null;
      void doc.destroy().catch(() => undefined);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Highlights                                                              */
  /* ---------------------------------------------------------------------- */

  /** Entry point for the popover's 高亮 action (PDF overlay or note writeback). */
  private applyHighlight(text: string, page?: number): void {
    if (!this.file) return;
    if (this.fileKind === "markdown") {
      void this.applyMarkdownHighlight();
      return;
    }
    if (this.fileKind !== "pdf") return;
    this.applyPdfHighlight(text, page);
  }

  private applyPdfHighlight(text: string, page?: number): void {
    const file = this.file;
    const selection = this.contentEl.doc.getSelection();
    if (
      !file ||
      !selection ||
      selection.rangeCount === 0 ||
      selection.isCollapsed
    ) {
      return;
    }

    // Read the exact offset before touching the page DOM so the overlay layers
    // can never leave the reader somewhere else.
    const scrollTop = this.documentEl.scrollTop;
    const range = selection.getRangeAt(0);
    const pages = this.pagesEl.querySelectorAll<HTMLElement>(".pl-page");
    const grouped = new Map<number, PdfHighlightRect[]>();

    for (const clientRect of Array.from(range.getClientRects())) {
      if (clientRect.width <= 0 || clientRect.height <= 0) continue;
      pages.forEach((pageEl, index) => {
        const box = pageEl.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) return;
        const left = Math.max(clientRect.left, box.left);
        const right = Math.min(clientRect.right, box.right);
        const top = Math.max(clientRect.top, box.top);
        const bottom = Math.min(clientRect.bottom, box.bottom);
        const width = right - left;
        const height = bottom - top;
        if (width <= 0.5 || height <= 0.5) return;
        const pageNumber = Number(pageEl.dataset.page) || page || index + 1;
        const rects = grouped.get(pageNumber) ?? [];
        rects.push({
          x: (left - box.left) / box.width,
          y: (top - box.top) / box.height,
          w: width / box.width,
          h: height / box.height,
        });
        grouped.set(pageNumber, rects);
      });
    }

    if (grouped.size === 0) return;

    const highlight: PdfHighlight = {
      id: createHighlightId(this.contentEl.win),
      pages: Array.from(grouped.entries())
        .map(([pageNumber, rects]) => ({ page: pageNumber, rects }))
        .sort((a, b) => a.page - b.page),
      text: (text ?? "").trim().slice(0, 6000),
      createdAt: Date.now(),
    };

    this.pdfHighlights.push(highlight);
    this.plugin.sessions.patch(file.path, {
      highlights: this.pdfHighlights.slice(),
      scrollTop,
    });
    this.renderPdfHighlights();
    this.holdPdfScroll(scrollTop);
  }

  /**
   * Keep the exact PDF offset across an overlay rebuild.
   *
   * The highlight layers are appended inside the page stack; in Chromium they
   * are layout-neutral (absolute, `inset: 0`), so the common case is a no-op.
   * The re-assert is guarded by a drift check so it can only correct a genuine
   * shift (scroll anchoring, a queued engine relayout) and never fights a
   * deliberate scroll.
   */
  private holdPdfScroll(top: number): void {
    const token = this.loadToken;
    const restore = (): void => {
      if (token !== this.loadToken || this.fileKind !== "pdf") return;
      if (Math.abs(this.documentEl.scrollTop - top) > 0.5) {
        this.documentEl.scrollTop = top;
      }
    };
    restore();
    this.contentEl.win.requestAnimationFrame(restore);
  }

  /** Rebuild the per-page overlay layers from `pdfHighlights`. */
  private renderPdfHighlights(): void {
    if (!this.pagesEl) return;
    const byPage = new Map<number, PdfHighlight[]>();
    for (const highlight of this.pdfHighlights) {
      if (!Array.isArray(highlight.pages)) continue;
      for (const entry of highlight.pages) {
        if (!Number.isFinite(entry.page) || !Array.isArray(entry.rects)) continue;
        const list = byPage.get(entry.page) ?? [];
        list.push(highlight);
        byPage.set(entry.page, list);
      }
    }

    const pages = this.pagesEl.querySelectorAll<HTMLElement>(".pl-page");
    pages.forEach((pageEl, index) => {
      const pageNumber = Number(pageEl.dataset.page) || index + 1;
      let layer = pageEl.querySelector<HTMLElement>(".pl-highlight-layer");
      if (!layer) {
        layer = pageEl.createDiv({ cls: "pl-highlight-layer" });
      }
      layer.replaceChildren();

      const highlights = byPage.get(pageNumber);
      if (!highlights) return;
      for (const highlight of highlights) {
        const entry = highlight.pages.find((p) => p.page === pageNumber);
        if (!entry) continue;
        for (const rect of entry.rects) {
          const el = layer.createDiv({ cls: "pl-highlight" });
          el.style.left = `${rect.x * 100}%`;
          el.style.top = `${rect.y * 100}%`;
          el.style.width = `${rect.w * 100}%`;
          el.style.height = `${rect.h * 100}%`;
          el.title = highlight.text;
          el.addEventListener("click", (event) => {
            event.stopPropagation();
            this.removePdfHighlight(highlight.id);
          });
        }
      }
    });
  }

  private removePdfHighlight(id: string): void {
    const index = this.pdfHighlights.findIndex((item) => item.id === id);
    if (index === -1) return;
    const scrollTop = this.documentEl.scrollTop;
    this.pdfHighlights.splice(index, 1);
    const file = this.file;
    if (file) {
      this.plugin.sessions.patch(file.path, {
        highlights: this.pdfHighlights.slice(),
        scrollTop,
      });
    }
    this.renderPdfHighlights();
    this.holdPdfScroll(scrollTop);
    new Notice("已移除高亮");
  }

  private async applyMarkdownHighlight(): Promise<void> {
    const file = this.file;
    if (!file || this.fileKind !== "markdown") return;
    const selection = this.contentEl.doc.getSelection();
    const selected = selection?.toString() ?? "";
    if (!selected.trim()) return;
    // Capture the reading position before the vault write can touch the DOM;
    // this is the last frame in which the sizer still has its full height.
    const scrollTop = this.documentEl.scrollTop;

    const outcome: { status: MarkdownHighlightStatus } = { status: "not-found" };
    try {
      await this.app.vault.process(file, (data) => {
        const result = toggleMarkdownHighlight(data, selected);
        outcome.status = result.status;
        return result.data;
      });
    } catch (error) {
      console.error("PaperLens: failed to write Markdown highlight", error);
      new Notice("无法写入 Markdown 高亮。");
      return;
    }

    if (outcome.status === "added" || outcome.status === "removed") {
      new Notice(
        outcome.status === "added" ? "已写入 Markdown 高亮" : "已移除 Markdown 高亮",
      );
      this.plugin.sessions.patch(file.path, { scrollTop });
      await this.openMarkdown(file, this.loadToken, scrollTop);
      return;
    }
    if (outcome.status === "ambiguous") {
      new Notice("选中文字在源码中出现多次，暂未写入高亮。");
      return;
    }
    new Notice("未能在 Markdown 源码中定位选中文字。");
  }

  /* ---------------------------------------------------------------------- */
  /* Outline                                                                 */
  /* ---------------------------------------------------------------------- */

  private handleOutlineToggle = (): void => {
    this.setOutlineOpen(this.rootEl?.dataset.outline !== "open");
  };

  /** Apply open/closed, update the DOM mirrors and the persisted setting. */
  private setOutlineOpen(open: boolean, persist = true): void {
    const value = open !== false;
    if (this.rootEl) this.rootEl.dataset.outline = value ? "open" : "closed";
    if (this.outlineEl) this.outlineEl.dataset.open = String(value);
    if (this.outlineToggleBtn) {
      this.outlineToggleBtn.classList.toggle("is-active", value);
      this.outlineToggleBtn.setAttribute("aria-expanded", String(value));
      const label = value ? "隐藏大纲" : "显示大纲";
      this.outlineToggleBtn.setAttribute("aria-label", label);
      this.outlineToggleBtn.setAttribute("title", label);
    }
    this.plugin.settings.outlineOpen = value;
    if (persist) void this.plugin.saveSettings();
  }

  /** Drop every row and fall back to the empty state. */
  private clearOutline(): void {
    this.outlineDocKind = null;
    this.markdownHeadingEls = [];
    this.outlineItemEls = [];
    this.outlineActiveIndex = -1;
    if (this.outlineListEl) this.outlineListEl.replaceChildren();
    if (this.outlineEmptyEl) this.outlineEmptyEl.hidden = false;
  }

  /**
   * Rebuild `.pl-outline__list` from flat rows. An empty list unhides the
   * empty-state paragraph instead of leaving a blank column.
   */
  private setOutlineItems(
    items: Array<{ level: number; text: string; page?: number }>,
  ): void {
    if (!this.outlineListEl) return;
    this.outlineListEl.replaceChildren();
    this.outlineItemEls = [];
    this.outlineActiveIndex = -1;

    if (items.length === 0) {
      if (this.outlineEmptyEl) this.outlineEmptyEl.hidden = false;
      return;
    }
    if (this.outlineEmptyEl) this.outlineEmptyEl.hidden = true;

    items.forEach((item, index) => {
      const li = this.outlineListEl.createEl("li", {
        cls: "pl-outline__item",
      });
      li.dataset.level = String(item.level);
      li.dataset.index = String(index);
      if (typeof item.page === "number") {
        li.dataset.page = String(item.page);
      }
      const button = li.createEl("button", {
        cls: "pl-outline__link",
        text: item.text,
      });
      button.type = "button";
      button.setAttribute("title", item.text);
      button.addEventListener("click", () => this.handleOutlineItemClick(index));
      this.outlineItemEls.push(li);
    });
  }

  private renderMarkdownOutline(body: string): void {
    const headings = parseMarkdownHeadings(body);
    const rendered = Array.from(
      this.markdownSizerEl.querySelectorAll<HTMLElement>(
        "h1, h2, h3, h4, h5, h6",
      ),
    );
    this.outlineDocKind = "markdown";
    this.markdownHeadingEls = matchHeadingElements(headings, rendered);
    this.setOutlineItems(
      headings.map((heading) => ({ level: heading.level, text: heading.text })),
    );
    this.updateMarkdownOutlineActive();
  }

  private handleOutlineItemClick(index: number): void {
    if (this.outlineDocKind === "markdown") {
      this.setOutlineActive(index);
      this.scrollToMarkdownHeading(index);
      return;
    }
    if (this.outlineDocKind !== "pdf") return;
    const page = Number(this.outlineItemEls[index]?.dataset.page);
    if (!Number.isFinite(page)) return;
    this.goToPage(page);
    this.updatePdfOutlineActive(this.currentPage);
  }

  /** Scroll `.pl-document` so the heading sits ~12px below the top edge. */
  private scrollToMarkdownHeading(index: number): void {
    const el = this.markdownHeadingEls[index];
    if (!el) return;
    const containerTop = this.documentEl.getBoundingClientRect().top;
    const top =
      this.documentEl.scrollTop +
      (el.getBoundingClientRect().top - containerTop) -
      MARKDOWN_OUTLINE_ANCHOR;
    const reduce = this.contentEl.win.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    this.documentEl.scrollTo({
      top: Math.max(0, top),
      behavior: reduce ? "auto" : "smooth",
    });
  }

  /** Highlight the last Markdown heading above `scrollTop + 80`. */
  private updateMarkdownOutlineActive(): void {
    if (this.outlineDocKind !== "markdown") return;
    if (this.markdownHeadingEls.length === 0) return;
    const containerTop = this.documentEl.getBoundingClientRect().top;
    let active = -1;
    this.markdownHeadingEls.forEach((el, index) => {
      if (!el) return;
      // Viewport-relative offset equals the heading's document offset minus
      // scrollTop, so the 80px reading line is simply `top <= 80`.
      const top = el.getBoundingClientRect().top - containerTop;
      if (top <= MARKDOWN_OUTLINE_OFFSET) active = index;
    });
    this.setOutlineActive(active);
  }

  /** Highlight the last PDF bookmark at or before the current page. */
  private updatePdfOutlineActive(page: number): void {
    if (this.outlineDocKind !== "pdf") return;
    let active = -1;
    this.outlineItemEls.forEach((li, index) => {
      const value = Number(li.dataset.page);
      if (Number.isFinite(value) && value <= page) active = index;
    });
    this.setOutlineActive(active);
  }

  private setOutlineActive(index: number): void {
    if (this.outlineActiveIndex === index) return;
    this.outlineActiveIndex = index;
    this.outlineItemEls.forEach((li, i) => {
      li.classList.toggle("is-active", i === index);
    });
    if (index >= 0) this.revealOutlineItem(index);
  }

  /** Keep the active row inside the sidebar's own scroll viewport. */
  private revealOutlineItem(index: number): void {
    const item = this.outlineItemEls[index];
    const nav = this.outlineNavEl;
    if (!item || !nav || nav.clientHeight === 0) return;
    const itemRect = item.getBoundingClientRect();
    const navRect = nav.getBoundingClientRect();
    if (itemRect.top < navRect.top) {
      nav.scrollTop -= navRect.top - itemRect.top + 8;
    } else if (itemRect.bottom > navRect.bottom) {
      nav.scrollTop += itemRect.bottom - navRect.bottom + 8;
    }
  }

  private async loadPdfOutline(token: number): Promise<void> {
    const viewer = this.viewer;
    if (!viewer) {
      this.clearOutline();
      return;
    }
    let entries: PdfOutlineEntry[] = [];
    try {
      entries = await viewer.getOutline();
    } catch (error) {
      console.error("PaperLens: failed to read PDF outline", error);
      entries = [];
    }
    if (
      token !== this.loadToken ||
      this.viewer !== viewer ||
      this.fileKind !== "pdf"
    ) {
      return;
    }
    this.outlineDocKind = "pdf";
    this.markdownHeadingEls = [];
    this.setOutlineItems(
      entries.map((entry) => ({
        level: entry.level,
        text: entry.title,
        page: entry.page,
      })),
    );
    this.updatePdfOutlineActive(this.currentPage);
  }

  /* ---------------------------------------------------------------------- */
  /* Navigation / zoom / chat                                                */
  /* ---------------------------------------------------------------------- */

  private setTitleText(title: string): void {
    this.paperTitleEl.textContent = title;
    this.paperTitleEl.setAttribute("title", title);
  }

  private goToPage(page: number): void {
    if (this.fileKind === "markdown") return;
    if (!this.viewer || this.pageCount === 0) return;
    const next = Math.min(this.pageCount, Math.max(1, Math.round(page)));
    this.viewer.goToPage(next);
    this.currentPage = next;
    this.pageInput.value = String(next);
    this.chat?.setCurrentPage(next);
  }

  private submitPageInput(): void {
    const value = Number.parseInt(this.pageInput.value, 10);
    if (!Number.isFinite(value)) {
      this.pageInput.value = String(this.currentPage);
      return;
    }
    this.goToPage(value);
    this.pageInput.value = String(this.currentPage);
  }

  private zoomBy(factor: number): void {
    void this.setZoom(this.zoom * factor);
  }

  private async setZoom(factor: number): Promise<void> {
    if (this.fileKind === "markdown") return;
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, factor));
    this.zoom = next;
    this.zoomLabelEl.textContent = `${Math.round(next * 100)}%`;
    const viewer = this.viewer;
    if (!viewer) return;
    await viewer.setZoom(next);
    if (this.viewer !== viewer) return;
    this.zoom = viewer.getZoom();
    this.zoomLabelEl.textContent = `${Math.round(this.zoom * 100)}%`;
    this.popover?.refreshFromSelection();
  }

  private setChatOpen(open: boolean): void {
    this.chatOpen = open;
    if (!this.chatEl || !this.chatToggleBtn) return;
    this.chatEl.dataset.open = String(open);
    this.chatToggleBtn.classList.toggle("is-active", open);
    this.chatToggleBtn.setAttribute("aria-expanded", String(open));
    const closedLabel = this.fileKind === "markdown" ? "笔记对话" : "论文对话";
    const label = open ? "关闭对话" : closedLabel;
    this.chatToggleBtn.setAttribute("aria-label", label);
    this.chatToggleBtn.setAttribute("title", label);
    if (this.rootEl) this.rootEl.dataset.chatOpen = String(open);
    const win = this.contentEl.win;
    if (this.chatResizeTimer !== null) {
      win.clearTimeout(this.chatResizeTimer);
    }
    this.chatResizeTimer = win.setTimeout(() => {
      this.chatResizeTimer = null;
      this.popover?.refreshFromSelection();
    }, 260);
  }

  /* ---------------------------------------------------------------------- */
  /* Chat drawer width                                                       */
  /* ---------------------------------------------------------------------- */

  /** Sync the drawer width to the setting (or let CSS own it when narrow). */
  applyChatWidth(): void {
    if (!this.rootEl || !this.chatEl) return;
    const win = this.contentEl.win;
    const percent = this.clampChatWidthPercent(
      this.plugin.settings.chatWidthPercent,
    );
    if (win.innerWidth <= CHAT_NARROW_BREAKPOINT) {
      this.rootEl.style.removeProperty("--pl-chat-w");
    } else {
      this.rootEl.style.setProperty("--pl-chat-w", `${percent}%`);
    }
    this.chatResizerEl?.setAttribute("aria-valuenow", String(percent));
  }

  private clampChatWidthPercent(value: number): number {
    const rounded = Number.isFinite(value)
      ? Math.round(value)
      : CHAT_DEFAULT_PERCENT;
    return Math.max(CHAT_MIN_PERCENT, Math.min(CHAT_MAX_PERCENT, rounded));
  }

  /** Apply a width immediately and, when asked, persist it. */
  private setChatWidthPercent(percent: number, persist: boolean): void {
    if (!this.rootEl) return;
    const clamped = this.clampChatWidthPercent(percent);
    if (this.contentEl.win.innerWidth > CHAT_NARROW_BREAKPOINT) {
      this.rootEl.style.setProperty("--pl-chat-w", `${clamped}%`);
    }
    this.chatResizerEl?.setAttribute("aria-valuenow", String(clamped));
    this.plugin.settings.chatWidthPercent = clamped;
    if (persist) void this.plugin.saveSettings();
  }

  private handleChatResizeStart = (event: PointerEvent): void => {
    if (!this.rootEl || !this.chatEl || !this.chatResizerEl) return;
    const win = this.contentEl.win;
    if (win.innerWidth <= CHAT_NARROW_BREAKPOINT) return;
    event.preventDefault();
    const bodyWidth = this.bodyEl.getBoundingClientRect().width;
    this.isResizingChat = true;
    this.chatResizeStartX = event.clientX;
    this.chatResizeStartPercent = this.clampChatWidthPercent(
      this.plugin.settings.chatWidthPercent,
    );
    this.chatResizeCurrentPercent = this.chatResizeStartPercent;
    this.chatResizeBodyWidth = bodyWidth > 0 ? bodyWidth : win.innerWidth;
    try {
      this.chatResizerEl.setPointerCapture(event.pointerId);
    } catch {
      /* a stale pointer id must not abort the drag */
    }
    this.rootEl.classList.add("is-resizing");
  };

  private handleChatResizeMove = (event: PointerEvent): void => {
    if (!this.isResizingChat || !this.rootEl) return;
    event.preventDefault();
    const percent = this.clampChatWidthPercent(
      this.chatResizeStartPercent -
        ((event.clientX - this.chatResizeStartX) / this.chatResizeBodyWidth) *
          100,
    );
    this.chatResizeCurrentPercent = percent;
    this.rootEl.style.setProperty("--pl-chat-w", `${percent}%`);
    this.chatResizerEl?.setAttribute("aria-valuenow", String(percent));
  };

  private handleChatResizeEnd = (event: PointerEvent): void => {
    if (!this.isResizingChat) return;
    this.isResizingChat = false;
    this.rootEl?.classList.remove("is-resizing");
    if (this.chatResizerEl) {
      try {
        this.chatResizerEl.releasePointerCapture(event.pointerId);
      } catch {
        /* capture already released */
      }
    }
    this.setChatWidthPercent(this.chatResizeCurrentPercent, true);
  };

  private handleChatResizerKeyDown = (event: KeyboardEvent): void => {
    const current = this.clampChatWidthPercent(
      this.plugin.settings.chatWidthPercent,
    );
    let next: number | null = null;
    if (event.key === "ArrowLeft") {
      next = current + CHAT_KEYBOARD_STEP;
    } else if (event.key === "ArrowRight") {
      next = current - CHAT_KEYBOARD_STEP;
    } else if (event.key === "Home") {
      next = CHAT_MIN_PERCENT;
    } else if (event.key === "End") {
      next = CHAT_MAX_PERCENT;
    }
    if (next === null) return;
    event.preventDefault();
    this.setChatWidthPercent(next, true);
  };

  private handleChatResizerDoubleClick = (): void => {
    this.setChatWidthPercent(CHAT_DEFAULT_PERCENT, true);
  };

  private createChatHost(): ChatHost {
    return {
      getTitle: () => this.documentTitle || this.file?.basename || "论文",
      getPageCount: () => this.pageCount,
      getCurrentPage: () =>
        this.viewer?.getCurrentPage() ?? Math.max(1, this.currentPage),
      getCurrentPageText: async () => {
        if (this.fileKind === "markdown") return "";
        if (!this.viewer) return "";
        try {
          return await this.viewer.getPageText(this.viewer.getCurrentPage());
        } catch {
          return "";
        }
      },
      getPaperText: () => this.paperText,
      ensurePaperText: async () => {
        if (this.paperText) return this.paperText;
        const file = this.file;
        if (!file) return null;
        if (this.fileKind === "markdown" && this.markdownText) {
          return this.markdownText;
        }
        const token = this.loadToken;
        try {
          const text = await this.plugin.getPaperText(file);
          if (token === this.loadToken) this.paperText = text;
          return text;
        } catch (error) {
          console.error("PaperLens: failed to extract paper text", error);
          return null;
        }
      },
      getFilePath: () => this.file?.path ?? null,
      getDocumentKind: () => this.fileKind ?? "pdf",
      openSettings: () => this.plugin.openSettings(),
      closeChat: () => this.setChatOpen(false),
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Events                                                                  */
  /* ---------------------------------------------------------------------- */

  private handleScroll = (): void => {
    if (this.scrollRaf !== null) return;
    const win = this.contentEl.win;
    this.scrollRaf = win.requestAnimationFrame(() => {
      this.scrollRaf = null;
      if (!this.file) return;
      if (this.fileKind === "markdown") {
        // While the sizer is being emptied/re-rendered `scrollTop` is clamped
        // to 0; persisting that would destroy the reader's real position.
        if (this.markdownRelayout) return;
        this.updateMarkdownProgress();
        this.updateMarkdownOutlineActive();
        this.plugin.sessions.patch(this.file.path, {
          scrollTop: this.documentEl.scrollTop,
        });
        this.popover?.refreshFromSelection();
        return;
      }
      if (!this.viewer) return;
      const ratio = this.viewer.getScrollRatio();
      this.progressBar.style.setProperty("width", `${Math.round(ratio * 100)}%`);
      this.plugin.sessions.patch(this.file.path, {
        scrollTop: this.viewer.getScrollTop(),
      });
      this.popover?.refreshFromSelection();
    });
  };

  private handleKeyDown = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement | null;
    const tag = target?.tagName?.toLowerCase() ?? "";
    const isField = tag === "input" || tag === "textarea";

    if (
      (event.ctrlKey || event.metaKey) &&
      (event.key === "=" ||
        event.key === "+" ||
        event.key === "-" ||
        event.key === "_")
    ) {
      if (this.fileKind === "markdown") return;
      event.preventDefault();
      if (event.key === "-" || event.key === "_") {
        this.zoomBy(1 / ZOOM_STEP);
      } else {
        this.zoomBy(ZOOM_STEP);
      }
      return;
    }

    if (event.key === "Escape") {
      if (this.popover?.isVisible) {
        event.preventDefault();
        this.popover.hideAndRestoreFocus();
        return;
      }
      if (this.chatOpen) {
        event.preventDefault();
        this.setChatOpen(false);
      }
      return;
    }

    if (event.key === "PageUp" || event.key === "PageDown") {
      if (isField || this.fileKind === "markdown") return;
      const inDocument =
        target === this.documentEl || this.documentEl.contains(target);
      if (!inDocument) return;
      event.preventDefault();
      this.goToPage(
        this.currentPage + (event.key === "PageDown" ? 1 : -1),
      );
      return;
    }

    if (event.key === "Enter" && target === this.pageInput) {
      event.preventDefault();
      this.submitPageInput();
    }
  };

  private handleOutsideMouseDown = (event: MouseEvent): void => {
    const win = this.contentEl.win;
    const targetEl = event.target as HTMLElement | null;
    // Obsidian renders menus outside the reader; interacting with one must not
    // dismiss the chat drawer or the selection popover underneath it.
    if (targetEl?.closest(".menu")) return;
    if (this.chatOpen && win.innerWidth <= 900) {
      const target = targetEl;
      const toggle = target ? this.chatToggleBtn.contains(target) : false;
      const rect = this.chatEl.getBoundingClientRect();
      const insideChat =
        rect.width > 0 &&
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      if (!toggle && !insideChat) this.setChatOpen(false);
    }

    const popover = this.popover;
    if (!popover?.isVisible) return;
    // The target-language menu is rendered outside the popover by Obsidian.
    // Hiding here would clear the selection before the menu item can act.
    if (popover.isMenuOpen) return;
    const target = targetEl;
    if (target && this.popoverEl.contains(target)) return;
    popover.hide();
  };

  private cancelScrollRaf(): void {
    if (this.scrollRaf === null) return;
    this.contentEl.win.cancelAnimationFrame(this.scrollRaf);
    this.scrollRaf = null;
  }

  private clearChatResizeTimer(): void {
    if (this.chatResizeTimer === null) return;
    this.contentEl.win.clearTimeout(this.chatResizeTimer);
    this.chatResizeTimer = null;
  }

  private clearMarkdownSelectionTimer(): void {
    if (this.markdownSelectionTimer === null) return;
    this.contentEl.win.clearTimeout(this.markdownSelectionTimer);
    this.markdownSelectionTimer = null;
  }

  private clearMarkdownRestoreTimers(): void {
    this.markdownRelayout = false;
    if (this.markdownRestoreTimers.length === 0) return;
    const win = this.contentEl.win;
    for (const handle of this.markdownRestoreTimers) win.clearTimeout(handle);
    this.markdownRestoreTimers = [];
  }
}

function createHighlightId(win: Window): string {
  const cryptoApi = win.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  return `hl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function hasRenderedContent(el: HTMLElement): boolean {
  if (el.childNodes.length === 0) return false;
  if ((el.textContent ?? "").trim().length > 0) return true;
  return Boolean(
    el.querySelector(
      "img, svg, canvas, video, hr, table, pre, blockquote, .callout, .markdown-embed, .internal-embed",
    ),
  );
}

/**
 * Pair each parsed heading with its rendered element.
 *
 * Text is the reliable key, walked in document order so repeated labels stay
 * aligned. When the rendered count matches exactly (the common case, since the
 * same Markdown was parsed and rendered), any row still unmatched falls back to
 * its own index — e.g. a heading whose label contains a formula.
 */
function matchHeadingElements(
  headings: readonly OutlineHeading[],
  elements: readonly HTMLElement[],
): Array<HTMLElement | null> {
  const matched: Array<HTMLElement | null> = headings.map(() => null);
  let cursor = 0;
  headings.forEach((heading, index) => {
    const label = normalizeHeadingLabel(heading.text);
    if (!label) return;
    for (let probe = cursor; probe < elements.length; probe += 1) {
      const text = normalizeHeadingLabel(elements[probe].textContent ?? "");
      if (text === label) {
        matched[index] = elements[probe];
        cursor = probe + 1;
        break;
      }
    }
  });
  if (elements.length === headings.length) {
    for (let index = 0; index < headings.length; index += 1) {
      if (!matched[index]) matched[index] = elements[index];
    }
  }
  return matched;
}

function splitFrontmatter(raw: string): { body: string; title: string } {
  const text = raw ?? "";
  const match = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(
    text,
  );
  if (!match) return { body: text, title: "" };
  // Only strip a real YAML-ish frontmatter block. A note that merely starts
  // with a horizontal rule followed by another rule must still render its body.
  if (!/^[ \t]*[A-Za-z0-9_-]+[ \t]*:/m.test(match[1])) {
    return { body: text, title: "" };
  }
  return {
    body: text.slice(match[0].length),
    title: readFrontmatterTitle(match[1]),
  };
}

function readFrontmatterTitle(block: string): string {
  const match = /^title[ \t]*:[ \t]*(.+)$/m.exec(block);
  if (!match) return "";
  return stripYamlQuotes(match[1].trim());
}

function stripYamlQuotes(value: string): string {
  const quoted =
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"));
  return quoted ? value.slice(1, -1).trim() : value;
}

function firstMarkdownHeading(body: string): string {
  const match = /^#[ \t]+(.+?)[ \t]*$/m.exec(body);
  return match ? match[1].trim() : "";
}

function iconButton(
  parent: HTMLElement,
  icon: string,
  label: string,
): HTMLButtonElement {
  const button = parent.createEl("button", { cls: "pl-icon-btn" });
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
  setIcon(button, icon);
  return button;
}

function sanitizeFileName(name: string): string {
  return name
    .replace(/[\\/:*?"<>|#[\]^]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function relativeDate(timestamp: number): string {
  if (!timestamp) return "";
  const then = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfThen = new Date(
    then.getFullYear(),
    then.getMonth(),
    then.getDate(),
  ).getTime();
  const days = Math.round((startOfToday - startOfThen) / 86400000);

  if (days <= 0) return "今天";
  if (days === 1) return "昨天";
  if (days < 7) return `${days} 天前`;
  if (days < 14) return "上周";
  if (days < 30) return `${Math.floor(days / 7)} 周前`;
  return `${then.getMonth() + 1} 月 ${then.getDate()} 日`;
}
