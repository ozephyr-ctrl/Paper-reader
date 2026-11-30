import { Menu, Notice, setIcon } from "obsidian";
import type PaperLensPlugin from "../main";
import type { SelectionInfo } from "../types";

const POPOVER_WIDTH = 320;
const GAP = 9;
const EDGE = 10;
const MAX_SELECTION_CHARS = 6000;

const LANGUAGES = ["简体中文", "繁體中文", "English", "日本語"];

type PopoverState = "bar" | "loading" | "ready" | "error" | "unconfigured";

export interface SelectionPopoverDeps {
  plugin: PaperLensPlugin;
  rootEl: HTMLElement;
  popoverEl: HTMLElement;
  getDocumentEl(): HTMLElement | null;
  onAskAI(text: string, page?: number): void;
  onHighlight(text: string, page?: number): void;
  openSettings(): void;
}

/**
 * Floating selection toolbar with an inline translation card.
 *
 * All coordinates are resolved against the reader root, which is the
 * `position: relative` ancestor, so the popover is never clipped by the
 * document scroller.
 */
export class SelectionPopover {
  private readonly deps: SelectionPopoverDeps;
  private readonly panelEl: HTMLElement;
  private readonly langChip: HTMLButtonElement;
  private readonly langChipLabel: HTMLSpanElement;
  private readonly bodyEl: HTMLElement;
  private readonly copyBtn: HTMLButtonElement;
  private readonly copyLabel: HTMLSpanElement;
  private readonly copyBarLabel: HTMLSpanElement;
  private readonly retryBtn: HTMLButtonElement;
  private readonly askBtn: HTMLButtonElement;
  private readonly settingsBtn: HTMLButtonElement;

  private selection: SelectionInfo | null = null;
  private anchorRect: DOMRect | null = null;
  private state: PopoverState = "bar";
  private translation = "";
  private abort: AbortController | null = null;
  private renderRaf: number | null = null;
  private copyTimer: number | null = null;
  private visible = false;
  private languageMenuOpen = false;

  constructor(deps: SelectionPopoverDeps) {
    this.deps = deps;

    const doc = deps.popoverEl.ownerDocument;
    deps.popoverEl.empty();
    deps.popoverEl.hidden = true;
    deps.popoverEl.setAttribute("role", "dialog");
    deps.popoverEl.setAttribute("aria-label", "选中文字操作");

    const bar = doc.createElement("div");
    bar.className = "pl-popover__bar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "选中文字操作");
    deps.popoverEl.appendChild(bar);

    const translateBtn = doc.createElement("button");
    translateBtn.className = "is-primary";
    translateBtn.setAttribute("aria-label", "翻译");
    setIcon(translateBtn, "languages");
    translateBtn.createSpan({ text: "翻译" });
    translateBtn.addEventListener("click", () => {
      void this.translate();
    });
    bar.appendChild(translateBtn);

    const highlightBtn = doc.createElement("button");
    highlightBtn.setAttribute("aria-label", "高亮");
    setIcon(highlightBtn, "highlighter");
    highlightBtn.createSpan({ text: "高亮" });
    highlightBtn.addEventListener("click", () => this.highlight());
    bar.appendChild(highlightBtn);

    const askBarBtn = doc.createElement("button");
    askBarBtn.setAttribute("aria-label", "问 AI");
    setIcon(askBarBtn, "sparkles");
    askBarBtn.createSpan({ text: "问 AI" });
    askBarBtn.addEventListener("click", () => this.askAI());
    bar.appendChild(askBarBtn);

    const copyBarBtn = doc.createElement("button");
    copyBarBtn.setAttribute("aria-label", "复制");
    setIcon(copyBarBtn, "copy");
    this.copyBarLabel = copyBarBtn.createSpan({ text: "复制" });
    copyBarBtn.addEventListener("click", () => {
      const text = this.selection?.text ?? "";
      void this.copyText(text, copyBarBtn);
    });
    bar.appendChild(copyBarBtn);

    // Keep the PDF text selection alive while a toolbar button is pressed.
    deps.popoverEl.addEventListener("mousedown", (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("button")) event.preventDefault();
    });

    const panel = doc.createElement("div");
    panel.className = "pl-popover__panel";
    panel.hidden = true;
    deps.popoverEl.appendChild(panel);
    this.panelEl = panel;

    const head = doc.createElement("div");
    head.className = "pl-popover__head";
    panel.appendChild(head);

    const label = doc.createElement("span");
    label.className = "pl-popover__label";
    label.textContent = "翻译";
    head.appendChild(label);

    const chip = doc.createElement("button");
    chip.className = "pl-langchip";
    chip.type = "button";
    chip.setAttribute("aria-label", "翻译目标语言");
    chip.setAttribute("aria-haspopup", "menu");
    chip.setAttribute("aria-expanded", "false");
    this.langChip = chip;
    const chipLabel = doc.createElement("span");
    this.langChipLabel = chipLabel;
    chip.appendChild(chipLabel);
    setIcon(chip.createSpan(), "chevron-down");
    chip.addEventListener("click", (event) => this.openLanguageMenu(event));
    head.appendChild(chip);

    const closeBtn = doc.createElement("button");
    closeBtn.className = "pl-icon-btn pl-icon-btn--sm";
    closeBtn.setAttribute("aria-label", "关闭翻译");
    closeBtn.setAttribute("title", "关闭翻译");
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => this.closePanel());
    head.appendChild(closeBtn);

    const body = doc.createElement("div");
    body.className = "pl-popover__body";
    body.setAttribute("aria-live", "polite");
    panel.appendChild(body);
    this.bodyEl = body;

    const actions = doc.createElement("div");
    actions.className = "pl-popover__actions";
    panel.appendChild(actions);

    const copy = doc.createElement("button");
    copy.className = "pl-btn-text";
    copy.type = "button";
    copy.setAttribute("aria-label", "复制译文");
    setIcon(copy, "copy");
    const copyLabel = doc.createElement("span");
    copyLabel.textContent = "复制译文";
    copy.appendChild(copyLabel);
    copy.addEventListener("click", () => {
      if (this.translation) void this.copyText(this.translation, copy);
    });
    actions.appendChild(copy);
    this.copyBtn = copy;
    this.copyLabel = copyLabel;

    const retry = doc.createElement("button");
    retry.className = "pl-btn-text";
    retry.type = "button";
    retry.setAttribute("aria-label", "重试");
    setIcon(retry, "rotate-ccw");
    retry.createSpan({ text: "重试" });
    retry.hidden = true;
    retry.addEventListener("click", () => {
      void this.translate();
    });
    actions.appendChild(retry);
    this.retryBtn = retry;

    const settings = doc.createElement("button");
    settings.className = "pl-btn-text";
    settings.type = "button";
    settings.setAttribute("aria-label", "打开设置");
    setIcon(settings, "settings");
    settings.createSpan({ text: "打开设置" });
    settings.hidden = true;
    settings.addEventListener("click", () => {
      this.deps.openSettings();
    });
    actions.appendChild(settings);
    this.settingsBtn = settings;

    const ask = doc.createElement("button");
    ask.className = "pl-btn-text is-accent";
    ask.type = "button";
    ask.setAttribute("aria-label", "追问");
    setIcon(ask, "corner-up-left");
    ask.createSpan({ text: "追问" });
    ask.addEventListener("click", () => this.askAI());
    actions.appendChild(ask);
    this.askBtn = ask;

    this.setLanguageLabel(this.deps.plugin.settings.targetLanguage);
  }

  get isVisible(): boolean {
    return this.visible;
  }

  /** True while the Obsidian menu (target language) is open. */
  get isMenuOpen(): boolean {
    return this.languageMenuOpen;
  }

  /** Show the compact toolbar for a fresh selection. */
  show(selection: SelectionInfo): void {
    if (!selection.text.trim()) {
      this.hide();
      return;
    }

    let text = selection.text.trim();
    if (text.length > MAX_SELECTION_CHARS) {
      text = text.slice(0, MAX_SELECTION_CHARS);
      new Notice("选中文字过长，已截取前 6000 个字符。");
    }

    this.abort?.abort();
    this.abort = null;
    this.translation = "";
    this.selection = { ...selection, text };
    this.anchorRect = selection.rect;
    if (this.spansMultiplePages()) {
      this.hide();
      return;
    }
    this.closePanel();
    this.visible = true;
    this.deps.popoverEl.hidden = false;
    this.setLanguageLabel(this.deps.plugin.settings.targetLanguage);
    this.place();
  }

  hide(): void {
    this.abort?.abort();
    this.abort = null;
    this.clearCopyTimer();
    this.resetCopyLabels();
    if (this.renderRaf !== null) {
      const win = this.deps.rootEl.ownerDocument.defaultView;
      win?.cancelAnimationFrame(this.renderRaf);
      this.renderRaf = null;
    }
    this.visible = false;
    this.deps.popoverEl.hidden = true;
    this.selection = null;
    this.anchorRect = null;
    this.state = "bar";
    this.translation = "";
    this.closePanel();
  }

  hideAndRestoreFocus(): void {
    if (!this.visible) return;
    this.hide();
    const win = this.deps.rootEl.ownerDocument.defaultView;
    // Restoring focus must not move the document scroller: without
    // `preventScroll` the browser may reveal the focused surface and drop the
    // reader back to the top of the document.
    win?.setTimeout(
      () => this.deps.getDocumentEl()?.focus({ preventScroll: true }),
      0,
    );
  }

  /** Re-read the live DOM selection; used while the document scrolls. */
  refreshFromSelection(): void {
    if (!this.visible) return;
    const doc = this.deps.rootEl.ownerDocument;
    const selection = doc.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      this.hide();
      return;
    }
    const range = selection.getRangeAt(0);
    const documentEl = this.deps.getDocumentEl();
    if (!documentEl || !documentEl.contains(range.commonAncestorContainer)) {
      this.hide();
      return;
    }
    if (this.spansMultiplePages()) {
      this.hide();
      return;
    }
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      this.hide();
      return;
    }
    this.anchorRect = rect;
    this.place();
  }

  repositionLiveSelection(): void {
    this.refreshFromSelection();
  }

  destroy(): void {
    this.hide();
    this.deps.popoverEl.empty();
  }

  /* ---------------------------------------------------------------------- */
  /* Translation                                                             */
  /* ---------------------------------------------------------------------- */

  private async translate(): Promise<void> {
    const text = this.selection?.text;
    if (!text) return;

    this.abort?.abort();
    const controller = new AbortController();
    this.abort = controller;
    this.translation = "";
    this.resetCopyLabels();
    this.bodyEl.setAttribute("aria-live", "off");
    this.setState("loading");
    this.showActions("loading");
    this.showPanel();
    this.renderLoading();
    this.placeAfterLayout();

    if (!this.deps.plugin.ai.isConfigured()) {
      this.showUnconfigured();
      return;
    }

    const language = LANGUAGES.includes(this.deps.plugin.settings.targetLanguage)
      ? this.deps.plugin.settings.targetLanguage
      : "简体中文";
    try {
      const result = await this.deps.plugin.ai.translate(text, language, {
        signal: controller.signal,
        onDelta: (delta) => {
          if (controller.signal.aborted) return;
          this.translation += delta;
          this.scheduleRender();
        },
      });

      if (controller.signal.aborted) return;
      this.translation = result;
      this.finishTranslation();
    } catch (error) {
      if (controller.signal.aborted) return;
      if (isAbortError(error)) return;
      this.showError(error);
    } finally {
      if (this.abort === controller) this.abort = null;
    }
  }

  private scheduleRender(): void {
    if (this.renderRaf !== null) return;
    const win = this.deps.rootEl.ownerDocument.defaultView;
    if (!win) {
      this.renderTranslation();
      return;
    }
    this.renderRaf = win.requestAnimationFrame(() => {
      this.renderRaf = null;
      this.renderTranslation();
    });
  }

  private renderTranslation(): void {
    if (this.state === "loading" && this.translation.length === 0) {
      this.renderLoading();
      return;
    }
    if (this.state !== "loading" && this.state !== "ready") return;
    this.bodyEl.empty();
    this.bodyEl.classList.remove("is-error");
    if (this.translation.length === 0) {
      this.renderLoading();
      return;
    }
    appendPlainText(this.bodyEl, this.translation);
    this.place();
  }

  private renderLoading(): void {
    this.bodyEl.empty();
    this.bodyEl.classList.remove("is-error");
    this.bodyEl.appendChild(createDots(this.bodyEl.ownerDocument, "正在翻译"));
  }

  private finishTranslation(): void {
    this.setState("ready");
    this.bodyEl.empty();
    this.bodyEl.classList.remove("is-error");
    appendPlainText(this.bodyEl, this.translation);
    this.bodyEl.setAttribute("aria-live", "polite");
    this.bodyEl.setAttribute("aria-atomic", "true");
    this.showActions("ready");
    this.showPanel();
    this.placeAfterLayout();
  }

  private showError(error: unknown): void {
    this.setState("error");
    this.bodyEl.empty();
    this.bodyEl.classList.add("is-error");
    this.bodyEl.setAttribute("aria-live", "polite");
    console.error("PaperLens: translation failed", error);

    const box = this.bodyEl.createDiv({ cls: "pl-error" });
    setIcon(box.createSpan(), "alert-circle");
    const text = box.createDiv();
    text.createSpan({ text: "翻译失败，请稍后再试。" });
    text.createSpan({
      cls: "pl-error__hint",
      text: "若持续失败，请在设置中检查接口地址与密钥。",
    });

    this.showActions("error");
    this.showPanel();
    this.placeAfterLayout();
  }

  private showUnconfigured(): void {
    this.setState("unconfigured");
    this.bodyEl.empty();
    this.bodyEl.classList.add("is-error");
    this.bodyEl.setAttribute("aria-live", "polite");

    const box = this.bodyEl.createDiv({ cls: "pl-error" });
    setIcon(box.createSpan(), "alert-circle");
    box.createDiv({ text: "尚未配置接口，请前往设置。" });

    this.showActions("unconfigured");
    this.showPanel();
    this.placeAfterLayout();
  }

  private showActions(state: PopoverState): void {
    this.copyBtn.hidden = state !== "ready";
    this.retryBtn.hidden = state !== "error";
    this.settingsBtn.hidden = state !== "unconfigured";
    this.askBtn.hidden = state === "unconfigured";
  }

  private askAI(): void {
    const selection = this.selection;
    if (!selection) return;
    this.hide();
    this.deps.onAskAI(selection.text, selection.page);
  }

  private highlight(): void {
    const selection = this.selection;
    if (!selection) return;
    this.hide();
    this.deps.onHighlight(selection.text, selection.page);
  }

  /* ---------------------------------------------------------------------- */
  /* Panel / language                                                        */
  /* ---------------------------------------------------------------------- */

  private showPanel(): void {
    this.panelEl.hidden = false;
    this.langChip.setAttribute(
      "aria-label",
      `翻译目标语言：${this.deps.plugin.settings.targetLanguage}`,
    );
  }

  private closePanel(): void {
    this.abort?.abort();
    this.abort = null;
    this.clearCopyTimer();
    this.resetCopyLabels();
    this.panelEl.hidden = true;
    this.state = "bar";
    this.bodyEl.empty();
    this.bodyEl.classList.remove("is-error");
    this.deps.popoverEl.classList.remove("is-translating", "is-error");
    this.showActions("bar");
    if (this.visible) this.placeAfterLayout();
  }

  private setState(state: PopoverState): void {
    this.state = state;
    this.deps.popoverEl.classList.toggle("is-translating", state === "loading");
    this.deps.popoverEl.classList.toggle("is-error", state === "error");
  }

  private setLanguageLabel(language: string): void {
    const label = LANGUAGES.includes(language) ? language : "简体中文";
    this.langChipLabel.textContent = label;
    this.langChip.setAttribute("aria-label", `翻译目标语言：${label}`);
  }

  private openLanguageMenu(event: MouseEvent): void {
    const menu = new Menu();
    const current = this.deps.plugin.settings.targetLanguage;
    for (const language of LANGUAGES) {
      menu.addItem((item) => {
        item
          .setTitle(language)
          .setChecked(language === current)
          .onClick(() => {
            if (this.deps.plugin.settings.targetLanguage === language) return;
            this.deps.plugin.settings.targetLanguage = language;
            this.setLanguageLabel(language);
            void this.deps.plugin.saveSettings();
            if (
              this.state === "ready" ||
              this.state === "error" ||
              this.state === "loading"
            ) {
              void this.translate();
            }
          });
      });
    }
    this.langChip.setAttribute("aria-expanded", "true");
    this.languageMenuOpen = true;
    menu.onHide(() => {
      this.languageMenuOpen = false;
      this.langChip.setAttribute("aria-expanded", "false");
    });
    menu.showAtMouseEvent(event);
  }

  /* ---------------------------------------------------------------------- */
  /* Placement                                                               */
  /* ---------------------------------------------------------------------- */

  private spansMultiplePages(): boolean {
    const doc = this.deps.rootEl.ownerDocument;
    const selection = doc.getSelection();
    if (!selection || selection.rangeCount === 0) return false;
    const range = selection.getRangeAt(0);
    const start = closestPage(range.startContainer);
    const end = closestPage(range.endContainer);
    return Boolean(start && end && start !== end);
  }

  private placeAfterLayout(): void {
    const win = this.deps.rootEl.ownerDocument.defaultView;
    if (!win) {
      this.place();
      return;
    }
    win.requestAnimationFrame(() => {
      win.requestAnimationFrame(() => this.place());
    });
  }

  private place(): void {
    if (!this.visible || !this.anchorRect) return;
    const root = this.deps.rootEl;
    const popover = this.deps.popoverEl;
    const rootRect = root.getBoundingClientRect();
    if (rootRect.width === 0) return;

    popover.hidden = false;
    const width = popover.offsetWidth || POPOVER_WIDTH;
    const height = popover.offsetHeight;

    const selectionTop = this.anchorRect.top - rootRect.top;
    const selectionBottom = this.anchorRect.bottom - rootRect.top;
    const centerX =
      this.anchorRect.left - rootRect.left + this.anchorRect.width / 2;

    const maxLeft = Math.max(EDGE, rootRect.width - width - EDGE);
    const left = clamp(centerX - width / 2, EDGE, maxLeft);

    let top = selectionTop - height - GAP;
    let placement: "above" | "below" = "above";
    if (top < 6) {
      top = selectionBottom + GAP;
      placement = "below";
    }

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
    popover.dataset.placement = placement;
  }

  /* ---------------------------------------------------------------------- */
  /* Copy                                                                    */
  /* ---------------------------------------------------------------------- */

  private async copyText(text: string, button: HTMLButtonElement): Promise<void> {
    if (!text) return;
    const win = this.deps.rootEl.ownerDocument.defaultView;
    try {
      if (!win?.navigator.clipboard) throw new Error("Clipboard unavailable");
      await win.navigator.clipboard.writeText(text);
      this.flashCopied(button);
    } catch {
      new Notice("复制失败，请手动选择文本复制。");
    }
  }

  private flashCopied(button: HTMLButtonElement): void {
    const label =
      button === this.copyBtn
        ? this.copyLabel
        : button.querySelector("span") ?? button;
    if (!label) return;
    const original = label.textContent ?? "";
    label.textContent = "已复制";
    this.clearCopyTimer();
    const win = this.deps.rootEl.ownerDocument.defaultView;
    if (!win) {
      label.textContent = original;
      return;
    }
    this.copyTimer = win.setTimeout(() => {
      this.copyTimer = null;
      label.textContent = original;
    }, 1400);
  }

  private clearCopyTimer(): void {
    if (this.copyTimer === null) return;
    const win = this.deps.rootEl.ownerDocument.defaultView;
    win?.clearTimeout(this.copyTimer);
    this.copyTimer = null;
  }

  private resetCopyLabels(): void {
    this.copyLabel.textContent = "复制译文";
    this.copyBarLabel.textContent = "复制";
  }
}

function closestPage(node: Node): Element | null {
  const element =
    node.nodeType === 1
      ? (node as Element)
      : (node.parentElement ?? null);
  return element?.closest(".pl-page") ?? null;
}

function createDots(doc: Document, label: string): HTMLElement {
  const dots = doc.createElement("span");
  dots.className = "pl-dots";
  dots.setAttribute("aria-label", label);
  for (let i = 0; i < 3; i += 1) {
    dots.appendChild(doc.createElement("i"));
  }
  return dots;
}

/** Append text while keeping hard line breaks without innerHTML. */
function appendPlainText(el: HTMLElement, text: string): void {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  lines.forEach((line, index) => {
    if (index > 0) el.appendChild(el.ownerDocument.createElement("br"));
    if (line.length > 0) el.appendChild(el.ownerDocument.createTextNode(line));
  });
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isAbortError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    (error as { name?: unknown }).name === "AbortError"
  );
}
