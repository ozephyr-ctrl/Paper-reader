import {
  App,
  Component,
  MarkdownRenderer,
  Menu,
  Notice,
  setIcon,
} from "obsidian";
import { AIError } from "../ai/client";
import { buildPaperChatMessages, selectFollowUpHistory } from "../ai/prompts";
import type PaperLensPlugin from "../main";
import type { AIMessage, ChatScope, ChatTurn, DocumentKind } from "../types";

export interface ChatHost {
  getTitle(): string;
  getPageCount(): number;
  getCurrentPage(): number;
  getCurrentPageText(): Promise<string>;
  getPaperText(): string | null;
  ensurePaperText(): Promise<string | null>;
  getFilePath(): string | null;
  getDocumentKind(): DocumentKind;
  openSettings(): void;
  closeChat(): void;
}

const PDF_SUGGESTIONS = [
  "用三句话概括这篇论文",
  "第 3 节的实验设计有什么问题？",
  "这篇工作有哪些局限？",
];

const MARKDOWN_SUGGESTIONS = [
  "用三句话概括这篇笔记",
  "这篇笔记的核心论点是什么？",
  "有哪些值得继续追问的问题？",
];

const STREAM_RENDER_MS = 100;
const STREAM_SCROLL_SLACK = 80;

interface StreamState {
  turn: ChatTurn;
  el: HTMLElement;
  body: HTMLElement;
  text: string;
  token: number;
  reasoning: string;
  reasoningView: ReasoningView | null;
  firstTokenAt: number | null;
}

interface ReasoningView {
  el: HTMLElement;
  body: HTMLElement;
  state: HTMLElement;
}

/**
 * Right-hand "论文对话" drawer: renders stored turns, streams answers into a
 * markdown bubble and keeps the composer/scope/quote state.
 */
export class ChatPanel {
  private readonly app: App;
  private readonly plugin: PaperLensPlugin;
  private readonly host: ChatHost;
  private readonly component: Component;

  private readonly chatEl: HTMLElement;
  private readonly eyebrowEl: HTMLElement;
  private readonly headingEl: HTMLElement;
  private readonly messagesEl: HTMLElement;

  private readonly textarea: HTMLTextAreaElement;
  private readonly sendBtn: HTMLButtonElement;
  private readonly hintEl: HTMLElement;
  private readonly scopeBtn: HTMLButtonElement;
  private readonly scopeLabel: HTMLSpanElement;
  private readonly followUpBtn: HTMLButtonElement;

  private readonly quoteEl: HTMLElement;
  private readonly quoteSrcEl: HTMLElement;
  private readonly quoteBodyNode: Text;

  private messages: ChatTurn[] = [];
  private filePath: string | null = null;
  private pageCount = 0;
  private currentPage = 1;
  private documentKind: DocumentKind = "pdf";

  private scope: ChatScope = "paper";
  private followUp = false;
  private quoteText: string | null = null;
  private quotePage: number | undefined;

  private generation = 0;
  private readonly renderTokens = new WeakMap<HTMLElement, number>();
  private abort: AbortController | null = null;
  private stream: StreamState | null = null;
  private streamTimer: number | null = null;
  private scrollTimer: number | null = null;
  private generating = false;
  private preparing = false;

  constructor(
    app: App,
    plugin: PaperLensPlugin,
    chatEl: HTMLElement,
    host: ChatHost,
    component: Component,
  ) {
    this.app = app;
    this.plugin = plugin;
    this.host = host;
    this.component = component;
    this.chatEl = chatEl;

    const doc = chatEl.ownerDocument;
    chatEl.empty();
    chatEl.setAttribute("aria-label", "论文对话");
    chatEl.dataset.open = "true";

    const head = chatEl.createDiv({ cls: "pl-chat__head" });
    this.eyebrowEl = head.createSpan({ cls: "pl-eyebrow", text: "PaperLens" });
    this.headingEl = head.createEl("h2", { text: "论文对话" });
    const actions = head.createDiv({ cls: "pl-chat__actions" });
    const copyChatBtn = createIconButton(doc, "copy", "复制对话");
    copyChatBtn.addEventListener("click", () => {
      void this.copyConversation();
    });
    actions.appendChild(copyChatBtn);
    const newChatBtn = createIconButton(doc, "rotate-ccw", "新对话");
    newChatBtn.addEventListener("click", () => this.newChat());
    actions.appendChild(newChatBtn);
    const closeChatBtn = createIconButton(doc, "x", "关闭对话");
    closeChatBtn.addEventListener("click", () => this.host.closeChat());
    actions.appendChild(closeChatBtn);

    this.messagesEl = chatEl.createDiv({ cls: "pl-chat__messages" });
    this.messagesEl.setAttribute("aria-live", "polite");
    this.messagesEl.addEventListener("click", (event) => {
      const target = event.target as HTMLElement | null;
      const link = target?.closest<HTMLAnchorElement>("a.internal-link");
      if (!link) return;
      const href = link.getAttribute("data-href") ?? link.getAttribute("href");
      if (!href) return;
      event.preventDefault();
      void this.app.workspace.openLinkText(href, this.filePath ?? "", false);
    });

    const composer = chatEl.createDiv({ cls: "pl-chat__composer" });

    this.quoteEl = composer.createDiv({ cls: "pl-quote" });
    this.quoteEl.hidden = true;
    const quoteTextBox = this.quoteEl.createDiv({ cls: "pl-quote__text" });
    this.quoteSrcEl = quoteTextBox.createSpan({ cls: "pl-quote__src" });
    this.quoteBodyNode = doc.createTextNode("");
    quoteTextBox.appendChild(this.quoteBodyNode);
    const quoteRemove = doc.createElement("button");
    quoteRemove.className = "pl-quote__remove";
    quoteRemove.type = "button";
    quoteRemove.setAttribute("aria-label", "移除引用");
    quoteRemove.setAttribute("title", "移除引用");
    setIcon(quoteRemove, "x");
    quoteRemove.addEventListener("click", () => this.clearQuote());
    this.quoteEl.appendChild(quoteRemove);

    this.textarea = doc.createElement("textarea");
    this.textarea.rows = 1;
    this.textarea.setAttribute("aria-label", "向论文提问");
    this.textarea.placeholder = "就这篇论文提问…";
    this.textarea.addEventListener("input", () => {
      this.growTextarea();
      this.updateSendState();
    });
    this.textarea.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey) return;
      if (event.isComposing) return;
      event.preventDefault();
      void this.send(this.textarea.value);
    });
    composer.appendChild(this.textarea);

    const composerActions = composer.createDiv({ cls: "pl-composer__actions" });
    this.scopeBtn = doc.createElement("button");
    this.scopeBtn.className = "pl-scope";
    this.scopeBtn.type = "button";
    this.scopeBtn.setAttribute("aria-haspopup", "menu");
    this.scopeBtn.setAttribute("aria-expanded", "false");
    this.scopeBtn.setAttribute("aria-label", "对话范围");
    this.scopeBtn.createSpan({ cls: "pl-scope__dot" });
    this.scopeLabel = this.scopeBtn.createSpan({ text: "整篇论文" });
    setIcon(this.scopeBtn.createSpan(), "chevron-down");
    this.scopeBtn.addEventListener("click", (event) =>
      this.openScopeMenu(event),
    );
    composerActions.appendChild(this.scopeBtn);

    this.followUpBtn = doc.createElement("button");
    this.followUpBtn.className = "pl-scope pl-followup";
    this.followUpBtn.type = "button";
    this.followUpBtn.setAttribute("aria-pressed", "false");
    this.followUpBtn.setAttribute("aria-label", "追问");
    this.followUpBtn.setAttribute("title", "追问：带上此前的问答");
    setIcon(this.followUpBtn.createSpan(), "corner-down-right");
    this.followUpBtn.createSpan({ text: "追问" });
    this.followUpBtn.addEventListener("click", () =>
      this.setFollowUp(!this.followUp),
    );
    composerActions.appendChild(this.followUpBtn);

    const right = composerActions.createDiv();
    this.hintEl = right.createSpan({ cls: "pl-composer__hint", text: "Enter 发送" });
    this.sendBtn = doc.createElement("button");
    this.sendBtn.className = "pl-send";
    this.sendBtn.type = "button";
    this.sendBtn.setAttribute("aria-label", "发送");
    setIcon(this.sendBtn, "arrow-up");
    this.sendBtn.disabled = true;
    this.sendBtn.addEventListener("click", () => {
      if (this.generating) {
        this.stop();
      } else {
        void this.send(this.textarea.value);
      }
    });
    right.appendChild(this.sendBtn);

    this.updateScopeLabel();
    this.updateSendState();
  }

  /* ---------------------------------------------------------------------- */
  /* Public API                                                              */
  /* ---------------------------------------------------------------------- */

  setFile(filePath: string | null, messages: ChatTurn[]): void {
    if (this.hasPendingStreamContent()) this.persist();
    this.resetStream();
    this.generation += 1;
    this.filePath = filePath;
    this.messages = Array.isArray(messages) ? messages.slice() : [];
    this.clearQuote();
    this.scope = "paper";
    this.setFollowUp(false);
    this.documentKind = "pdf";
    this.applyDocumentKindChrome();
    this.textarea.value = "";
    this.growTextarea();
    this.updateScopeLabel();
    this.updateSendState();
    this.renderMessages();
  }

  setPageCount(pageCount: number): void {
    this.pageCount = pageCount;
    this.updateEyebrow();
    this.updateScopeLabel();
  }

  setCurrentPage(page: number): void {
    this.currentPage = Math.max(1, Math.round(page));
    this.updateScopeLabel();
  }

  /** Switch the drawer between PDF-paper and Markdown-note presentation. */
  setDocumentKind(kind: DocumentKind): void {
    this.documentKind = kind;
    if (kind === "markdown") this.scope = "paper";
    this.applyDocumentKindChrome();
    this.updateScopeLabel();
    if (this.messages.length === 0 && !this.generating) this.renderMessages();
  }

  quote(text: string, page?: number): void {
    if (!text.trim()) return;
    this.quoteText = text;
    if (this.documentKind === "markdown") {
      this.quotePage = undefined;
      this.quoteSrcEl.textContent = "引用";
    } else {
      this.quotePage = page;
      this.quoteSrcEl.textContent = `引用 · 第 ${page ?? this.currentPage} 页`;
    }
    this.quoteBodyNode.nodeValue = text;
    this.quoteEl.hidden = false;
    this.textarea.focus();
  }

  focusInput(): void {
    this.textarea.focus();
  }

  newChat(): void {
    this.resetStream();
    this.generation += 1;
    this.messages = [];
    this.clearQuote();
    this.setFollowUp(false);
    this.textarea.value = "";
    this.growTextarea();
    this.updateSendState();
    this.persist();
    this.renderMessages();
    this.textarea.focus();
  }

  destroy(): void {
    if (this.hasPendingStreamContent()) this.persist();
    this.resetStream();
    this.generation += 1;
    this.messages = [];
    this.chatEl.empty();
  }

  /* ---------------------------------------------------------------------- */
  /* Message rendering                                                       */
  /* ---------------------------------------------------------------------- */

  private renderMessages(): void {
    const token = ++this.generation;
    this.messagesEl.setAttribute("aria-live", "polite");
    this.messagesEl.empty();

    if (this.messages.length === 0) {
      this.renderEmpty();
      this.scrollToBottom();
      return;
    }

    for (const turn of this.messages) {
      this.appendMessage(turn, false, token);
    }
    this.scrollToBottom();
    this.scheduleBottomScroll(token);
  }

  private renderEmpty(): void {
    const markdown = this.documentKind === "markdown";
    const empty = this.messagesEl.createDiv({ cls: "pl-empty" });
    const mark = empty.createSpan({ cls: "pl-empty__mark" });
    setIcon(mark, "message-square");
    empty.createEl("h3", {
      cls: "pl-empty__title",
      text: markdown ? "从这篇笔记开始" : "从这篇论文开始",
    });
    empty.createEl("p", {
      cls: "pl-empty__hint",
      text: markdown
        ? "回答会基于这篇笔记，随时可以接着追问。"
        : "回答会标出原文位置，随时可以接着追问。",
    });
    empty.createDiv({ cls: "pl-empty__label", text: "可以这样问" });

    const questions = markdown ? MARKDOWN_SUGGESTIONS : PDF_SUGGESTIONS;
    const suggestions = empty.createDiv({ cls: "pl-suggestions" });
    questions.forEach((question, index) => {
      const button = suggestions.createEl("button", { cls: "pl-suggestion" });
      button.type = "button";
      button.createSpan({
        cls: "pl-suggestion__index",
        text: String(index + 1).padStart(2, "0"),
      });
      button.createSpan({ cls: "pl-suggestion__text", text: question });
      const arrow = button.createSpan({ cls: "pl-suggestion__arrow" });
      setIcon(arrow, "arrow-right");
      button.addEventListener("click", () => {
        void this.send(question);
      });
    });

    empty.createEl("p", {
      cls: "pl-empty__foot",
      text: markdown
        ? "对话默认读取整篇笔记。"
        : "对话默认读取整篇论文，可在左下角收窄范围。",
    });
  }

  private appendMessage(
    turn: ChatTurn,
    streaming: boolean,
    token: number,
  ): { el: HTMLElement; body: HTMLElement } {
    const el = this.messagesEl.createDiv({
      cls: `pl-msg pl-msg--${turn.role}`,
    });
    if (streaming) el.classList.add("pl-msg--streaming");

    const meta = el.createDiv({ cls: "pl-msg__meta" });
    meta.textContent = streaming
      ? "正在生成"
      : turn.role === "user"
        ? `你 · ${formatTime(turn.createdAt)}`
        : "PaperLens";

    const body = el.createDiv({ cls: "pl-msg__body" });
    if (turn.role === "assistant" && turn.reasoning && turn.reasoning.trim().length > 0) {
      appendReasoning(el, body, turn.reasoning, streaming);
    }
    if (turn.role === "user") {
      appendPlainText(body, turn.content);
    } else {
      body.classList.add("markdown-rendered");
      if (turn.content.trim()) {
        void this.renderMarkdown(turn.content, body, token);
      }
    }

    if (!streaming && turn.content.trim()) {
      this.appendFoot(el, turn);
    }
    if (turn.role === "assistant" && !streaming) {
      appendUsage(el, turn);
    }

    return { el, body };
  }

  private appendFoot(el: HTMLElement, turn: ChatTurn): void {
    const foot = el.createDiv({ cls: "pl-msg__foot" });
    const copyLabel = turn.role === "user" ? "复制提问" : "复制回答";
    const copyBtn = createIconButton(el.ownerDocument, "copy", copyLabel);
    copyBtn.addEventListener("click", () => {
      void this.copyMessage(turn.content, copyLabel);
    });
    foot.appendChild(copyBtn);

    if (turn.role !== "assistant") return;

    const regenerateBtn = createIconButton(
      el.ownerDocument,
      "rotate-ccw",
      "重新生成",
    );
    regenerateBtn.addEventListener("click", () => {
      void this.regenerate(turn);
    });
    foot.appendChild(regenerateBtn);
  }

  private async renderMarkdown(
    markdown: string,
    target: HTMLElement,
    token: number,
  ): Promise<void> {
    const sequence = (this.renderTokens.get(target) ?? 0) + 1;
    this.renderTokens.set(target, sequence);
    const temp = target.ownerDocument.createElement("div");
    try {
      await MarkdownRenderer.render(
        this.app,
        markdown,
        temp,
        this.filePath ?? "",
        this.component,
      );
    } catch (error) {
      console.error("PaperLens: markdown render failed", error);
      if (token === this.generation) {
        target.replaceChildren();
        appendPlainText(target, markdown);
      }
      return;
    }
    if (token !== this.generation) return;
    if (this.renderTokens.get(target) !== sequence) return;
    target.replaceChildren(...Array.from(temp.childNodes));
  }

  /* ---------------------------------------------------------------------- */
  /* Sending / streaming                                                     */
  /* ---------------------------------------------------------------------- */

  private async send(
    rawQuestion: string,
    options: {
      appendUser?: boolean;
      quote?: string | null;
      page?: number;
    } = {},
  ): Promise<void> {
    if (this.preparing) return;
    this.preparing = true;
    try {
      await this.doSend(rawQuestion, options);
    } finally {
      this.preparing = false;
    }
  }

  private async doSend(
    rawQuestion: string,
    options: {
      appendUser?: boolean;
      quote?: string | null;
      page?: number;
    } = {},
  ): Promise<void> {
    const question = rawQuestion.trim();
    if (!question || this.generating || !this.filePath) return;

    if (!this.plugin.ai.isConfigured()) {
      new Notice("尚未配置接口，请前往设置。");
      this.plugin.openSettings();
      return;
    }

    const appendUser = options.appendUser !== false;
    const quote =
      options.quote !== undefined ? options.quote : this.quoteText;
    const page = options.page ?? this.quotePage;

    if (appendUser) {
      const userTurn: ChatTurn = {
        id: createId(this.chatEl.ownerDocument.defaultView),
        role: "user",
        content: question,
        quote: quote ?? undefined,
        page,
        createdAt: Date.now(),
        followUp: this.followUp,
      };
      this.messages.push(userTurn);
      this.removeEmptyState();
      this.appendMessage(userTurn, false, this.generation);
      this.textarea.value = "";
      this.growTextarea();
      this.updateSendState();
      this.scrollToBottom();
      this.persist();
    }

    const generation = this.generation;
    if (this.scope === "paper") {
      await this.host.ensurePaperText().catch(() => null);
    }
    if (!this.filePath || generation !== this.generation) return;

    const pageText = await this.host.getCurrentPageText().catch(() => "");
    if (generation !== this.generation) return;
    const paperText = this.host.getPaperText();
    const lastUserIndex = findLastUserIndex(this.messages);
    const history = selectFollowUpHistory(this.messages, lastUserIndex)
      .filter((turn) => turn.content.trim().length > 0)
      .map((turn) => ({ role: turn.role, content: turn.content }));

    const messages: AIMessage[] = buildPaperChatMessages({
      title: this.host.getTitle(),
      pageCount: this.documentKind === "markdown" ? 0 : this.host.getPageCount(),
      currentPage: this.host.getCurrentPage(),
      pageText: this.documentKind === "markdown" ? "" : pageText,
      paperText,
      quote: quote ?? undefined,
      quotePage: page,
      scope: this.scope,
      history,
      question,
      maxContextChars: this.plugin.settings.maxContextChars,
      documentKind: this.documentKind,
      systemPrompt: this.plugin.settings.systemPrompt,
      historyTurns: this.plugin.settings.historyTurns,
    });

    this.startStream(messages);
    this.clearQuote();
  }

  private startStream(messages: AIMessage[]): void {
    const turn: ChatTurn = {
      id: createId(this.chatEl.ownerDocument.defaultView),
      role: "assistant",
      content: "",
      createdAt: Date.now(),
    };
    this.messages.push(turn);

    this.generating = true;
    this.updateSendState();
    this.messagesEl.setAttribute("aria-live", "off");
    const token = this.generation;
    const rendered = this.appendMessage(turn, true, token);
    this.stream = {
      turn,
      el: rendered.el,
      body: rendered.body,
      text: "",
      token,
      reasoning: "",
      reasoningView: null,
      firstTokenAt: null,
    };
    this.scrollToBottom();

    const controller = new AbortController();
    this.abort = controller;

    this.plugin.ai
      .chat(messages, {
        signal: controller.signal,
        onDelta: (delta) => {
          if (controller.signal.aborted) return;
          if (!this.stream || this.stream.token !== token) return;
          if (this.stream.firstTokenAt === null) {
            this.stream.firstTokenAt = Date.now();
          }
          this.stream.text += delta;
          this.stream.turn.content = this.stream.text;
          this.scheduleStreamRender();
        },
        onReasoningDelta: (delta) => {
          if (controller.signal.aborted) return;
          const stream = this.stream;
          if (!stream || stream.token !== token) return;
          if (stream.firstTokenAt === null) stream.firstTokenAt = Date.now();
          stream.reasoning += delta;
          stream.turn.reasoning = stream.reasoning;
          this.ensureStreamReasoning(stream);
          // Throttle DOM updates with the answer stream; raw reasoning can be
          // thousands of tiny deltas and should not force a layout per token.
          this.scheduleStreamRender();
        },
        onUsage: (usage) => {
          if (controller.signal.aborted) return;
          const stream = this.stream;
          if (!stream || stream.token !== token) return;
          stream.turn.promptTokens = usage.promptTokens;
          stream.turn.cacheHitTokens = usage.cacheHitTokens;
          stream.turn.cacheMissTokens = usage.cacheMissTokens;
          stream.turn.completionTokens = usage.completionTokens;
        },
      })
      .then((text) => {
        if (controller.signal.aborted) {
          if (this.stream && this.stream.token === token) {
            void this.finishStream(true);
          }
          return;
        }
        if (!this.stream || this.stream.token !== token) return;
        this.stream.text = text || this.stream.text;
        this.stream.turn.content = this.stream.text;
        void this.finishStream(false);
      })
      .catch((error) => {
        if (controller.signal.aborted || isAbortError(error)) {
          if (this.stream && this.stream.token === token) {
            void this.finishStream(true);
          }
          return;
        }
        if (!this.stream || this.stream.token !== token) return;
        void this.finishStream(false, error);
      })
      .finally(() => {
        if (this.abort === controller) this.abort = null;
      });
  }

  private scheduleStreamRender(): void {
    if (this.streamTimer !== null) return;
    const win = this.chatEl.ownerDocument.defaultView;
    if (!win) {
      void this.renderStreamNow();
      return;
    }
    this.streamTimer = win.setTimeout(() => {
      this.streamTimer = null;
      void this.renderStreamNow();
    }, STREAM_RENDER_MS);
  }

  private async renderStreamNow(): Promise<void> {
    const stream = this.stream;
    if (!stream) return;
    if (stream.reasoningView) {
      stream.reasoningView.body.textContent = stream.reasoning;
    }
    await this.renderMarkdown(stream.text, stream.body, stream.token);
    if (this.stream !== stream) return;
    if (this.isNearBottom()) this.scrollToBottom();
  }

  private ensureStreamReasoning(stream: StreamState): void {
    if (stream.reasoningView) return;
    if (stream.reasoning.trim().length === 0) return;
    stream.reasoningView = appendReasoning(
      stream.el,
      stream.body,
      stream.reasoning,
      true,
    );
  }

  private async finishStream(aborted: boolean, error?: unknown): Promise<void> {
    const stream = this.stream;
    if (!stream) {
      this.generating = false;
      this.updateSendState();
      return;
    }

    this.clearStreamTimer();
    await this.renderMarkdown(stream.text, stream.body, stream.token);
    if (this.stream !== stream) return;

    stream.el.classList.remove("pl-msg--streaming");
    const meta = stream.el.querySelector<HTMLElement>(".pl-msg__meta");
    if (meta) meta.textContent = "PaperLens";
    stream.turn.content = stream.text;

    if (stream.reasoning.trim().length > 0) {
      this.ensureStreamReasoning(stream);
      if (stream.reasoningView) {
        stream.reasoningView.body.textContent = stream.reasoning;
        markReasoningDone(stream.reasoningView.state);
      }
      stream.turn.reasoning = stream.reasoning;
    }

    if (error && !aborted) {
      this.appendError(stream.body, error);
    }

    const hasContent = stream.text.trim().length > 0;
    const hasReasoning = stream.reasoning.trim().length > 0;

    const elapsed =
      stream.firstTokenAt !== null ? Date.now() - stream.firstTokenAt : 0;
    if (
      stream.firstTokenAt !== null &&
      typeof stream.turn.completionTokens === "number" &&
      stream.turn.completionTokens > 0 &&
      elapsed >= 200
    ) {
      stream.turn.outputDurationMs = elapsed;
    }

    if (hasContent) {
      this.appendFoot(stream.el, stream.turn);
    }
    if (hasContent || hasReasoning) {
      appendUsage(stream.el, stream.turn);
      this.persist();
    } else {
      this.messages = this.messages.filter((turn) => turn.id !== stream.turn.id);
      if (!error) stream.el.remove();
    }

    this.stream = null;
    this.generating = false;
    this.messagesEl.setAttribute("aria-live", "polite");
    this.updateSendState();
    this.scrollToBottom();
  }

  private appendError(body: HTMLElement, error?: unknown): void {
    if (body.querySelector(".pl-error")) return;
    const box = body.createDiv({ cls: "pl-error" });
    setIcon(box.createSpan(), "alert-circle");
    const text = box.createDiv();
    text.createSpan({ text: describeChatError(error) });
    const retry = text.createEl("button", {
      cls: "pl-btn-text",
      text: "重试",
    });
    retry.type = "button";
    retry.addEventListener("click", () => {
      void this.regenerate();
    });
  }

  private async regenerate(target?: ChatTurn): Promise<void> {
    if (this.generating) return;
    if (!this.plugin.ai.isConfigured()) {
      new Notice("尚未配置接口，请前往设置。");
      this.plugin.openSettings();
      return;
    }
    const assistantIndex =
      target !== undefined
        ? this.messages.findIndex((turn) => turn.id === target.id)
        : findLastIndex(this.messages, (turn) => turn.role === "assistant");
    if (target !== undefined && assistantIndex < 0) return;

    if (assistantIndex >= 0) this.messages.splice(assistantIndex);
    const userIndex = findLastUserIndex(this.messages);
    if (userIndex < 0) return;

    const userTurn = this.messages[userIndex];
    this.persist();
    this.renderMessages();
    await this.send(userTurn.content, {
      appendUser: false,
      quote: userTurn.quote ?? null,
      page: userTurn.page,
    });
  }

  private stop(): void {
    if (!this.generating) return;
    this.abort?.abort();
  }

  private resetStream(): void {
    this.abort?.abort();
    this.abort = null;
    this.clearStreamTimer();
    this.clearScrollTimer();
    this.stream = null;
    this.generating = false;
    this.messagesEl.setAttribute("aria-live", "polite");
    this.updateSendState();
  }

  /* ---------------------------------------------------------------------- */
  /* Composer / scope                                                        */
  /* ---------------------------------------------------------------------- */

  private openScopeMenu(event: MouseEvent): void {
    if (this.documentKind === "markdown") return;
    const menu = new Menu();
    menu.addItem((item) => {
      item
        .setTitle("整篇论文")
        .setChecked(this.scope === "paper")
        .onClick(() => {
          this.scope = "paper";
          this.updateScopeLabel();
        });
    });
    menu.addItem((item) => {
      item
        .setTitle(`当前页（第 ${this.host.getCurrentPage()} 页）`)
        .setChecked(this.scope === "page")
        .onClick(() => {
          this.scope = "page";
          this.updateScopeLabel();
        });
    });
    this.scopeBtn.setAttribute("aria-expanded", "true");
    menu.onHide(() => this.scopeBtn.setAttribute("aria-expanded", "false"));
    menu.showAtMouseEvent(event);
  }

  private setFollowUp(enabled: boolean): void {
    this.followUp = enabled;
    this.followUpBtn.classList.toggle("is-active", enabled);
    this.followUpBtn.setAttribute("aria-pressed", String(enabled));
  }

  private updateScopeLabel(): void {
    if (this.documentKind === "markdown") {
      this.scopeLabel.textContent = "整篇笔记";
      return;
    }
    if (this.scope === "page") {
      this.scopeLabel.textContent = `当前页（第 ${this.host.getCurrentPage()} 页）`;
    } else {
      this.scopeLabel.textContent = "整篇论文";
    }
  }

  private updateEyebrow(): void {
    if (this.documentKind === "markdown") {
      this.eyebrowEl.textContent = "PaperLens · 笔记";
      return;
    }
    this.eyebrowEl.textContent =
      this.pageCount > 0 ? `PaperLens · ${this.pageCount} 页` : "PaperLens";
  }

  /** Sync labels/affordances with the current document kind. */
  private applyDocumentKindChrome(): void {
    const markdown = this.documentKind === "markdown";
    if (markdown) this.scope = "paper";
    // Markdown chat is always whole-note, so the scope control is dead weight.
    this.scopeBtn.hidden = markdown;
    this.scopeBtn.classList.toggle("is-static", markdown);
    this.scopeBtn.disabled = markdown;
    this.scopeBtn.setAttribute("aria-disabled", String(markdown));
    this.scopeBtn.setAttribute("aria-expanded", "false");
    this.textarea.placeholder = markdown
      ? "就这篇笔记提问…"
      : "就这篇论文提问…";
    this.textarea.setAttribute(
      "aria-label",
      markdown ? "向笔记提问" : "向论文提问",
    );
    this.chatEl.setAttribute(
      "aria-label",
      markdown ? "笔记对话" : "论文对话",
    );
    this.headingEl.textContent = markdown ? "笔记对话" : "论文对话";
    this.updateEyebrow();
  }

  private growTextarea(): void {
    this.textarea.style.setProperty("height", "");
    const next = Math.min(this.textarea.scrollHeight || 40, 168);
    this.textarea.style.setProperty("height", `${Math.max(40, next)}px`);
  }

  private updateSendState(): void {
    this.sendBtn.classList.toggle("is-stop", this.generating);
    this.sendBtn.setAttribute(
      "aria-label",
      this.generating ? "停止生成" : "发送",
    );
    setIcon(this.sendBtn, this.generating ? "square" : "arrow-up");
    this.sendBtn.disabled = this.generating
      ? false
      : this.textarea.value.trim().length === 0;
    this.hintEl.hidden =
      this.generating || this.textarea.value.trim().length === 0;
  }

  private clearQuote(): void {
    this.quoteText = null;
    this.quotePage = undefined;
    this.quoteEl.hidden = true;
    this.quoteBodyNode.nodeValue = "";
    this.quoteSrcEl.textContent = "";
  }

  /* ---------------------------------------------------------------------- */
  /* Misc                                                                    */
  /* ---------------------------------------------------------------------- */

  private persist(): void {
    if (!this.filePath) return;
    const persisted = this.messages.filter(
      (turn) =>
        turn.role === "user" ||
        turn.content.trim().length > 0 ||
        Boolean(turn.reasoning && turn.reasoning.trim().length > 0),
    );
    this.plugin.sessions.setMessages(this.filePath, persisted);
  }

  private hasPendingStreamContent(): boolean {
    return Boolean(
      this.stream &&
        (this.stream.text.trim().length > 0 ||
          this.stream.reasoning.trim().length > 0),
    );
  }

  private removeEmptyState(): void {
    this.messagesEl.querySelector(".pl-empty")?.remove();
  }

  private isNearBottom(): boolean {
    const el = this.messagesEl;
    return el.scrollHeight - el.scrollTop - el.clientHeight < STREAM_SCROLL_SLACK;
  }

  private scrollToBottom(): void {
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private clearStreamTimer(): void {
    if (this.streamTimer === null) return;
    const win = this.chatEl.ownerDocument.defaultView;
    win?.clearTimeout(this.streamTimer);
    this.streamTimer = null;
  }

  private scheduleBottomScroll(token: number): void {
    this.clearScrollTimer();
    const win = this.chatEl.ownerDocument.defaultView;
    if (!win) return;
    this.scrollTimer = win.setTimeout(() => {
      this.scrollTimer = null;
      if (token === this.generation) this.scrollToBottom();
    }, 160);
  }

  private clearScrollTimer(): void {
    if (this.scrollTimer === null) return;
    const win = this.chatEl.ownerDocument.defaultView;
    win?.clearTimeout(this.scrollTimer);
    this.scrollTimer = null;
  }

  private async copyMessage(
    text: string,
    label: string,
  ): Promise<void> {
    if (!text) return;
    const win = this.chatEl.ownerDocument.defaultView;
    try {
      if (!win?.navigator.clipboard) throw new Error("Clipboard unavailable");
      await win.navigator.clipboard.writeText(text);
      new Notice(`${label.replace("复制", "已复制")}。`);
    } catch {
      new Notice("复制失败，请手动选择文本复制。");
    }
  }

  private async copyConversation(): Promise<void> {
    const messages = this.messages.filter(
      (turn) => turn.content.trim().length > 0,
    );
    if (messages.length === 0) {
      new Notice("当前还没有可复制的对话。");
      return;
    }
    const text = [
      `# ${this.host.getTitle()} · 对话`,
      ...messages.map(
        (turn) =>
          `## ${turn.role === "user" ? "你" : "PaperLens"}\n\n${turn.content.trim()}`,
      ),
    ].join("\n\n");
    await this.copyMessage(text, "复制对话");
  }
}

function createIconButton(
  doc: Document,
  icon: string,
  label: string,
): HTMLButtonElement {
  const button = doc.createElement("button");
  button.className = "pl-icon-btn pl-icon-btn--sm";
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
  setIcon(button, icon);
  return button;
}

function appendPlainText(el: HTMLElement, text: string): void {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  lines.forEach((line, index) => {
    if (index > 0) el.appendChild(el.ownerDocument.createElement("br"));
    if (line.length > 0) {
      el.appendChild(el.ownerDocument.createTextNode(line));
    }
  });
}

/**
 * Native, default-collapsed reasoning disclosure. The body is plain text: it
 * streams token-by-token and must never be parsed as Markdown/HTML.
 */
function appendReasoning(
  parent: HTMLElement,
  before: HTMLElement,
  text: string,
  streaming: boolean,
): ReasoningView {
  const doc = parent.ownerDocument;
  const details = doc.createElement("details");
  details.className = "pl-reasoning";

  const summary = doc.createElement("summary");
  summary.className = "pl-reasoning__summary";

  const chevron = doc.createElement("span");
  chevron.className = "pl-reasoning__chevron";
  summary.appendChild(chevron);

  const label = doc.createElement("span");
  label.className = "pl-reasoning__label";
  label.textContent = "思考过程";
  summary.appendChild(label);

  const state = doc.createElement("span");
  state.className = "pl-reasoning__state";
  state.textContent = streaming ? "正在思考…" : "已完成";
  if (!streaming) markReasoningDone(state);
  summary.appendChild(state);
  details.appendChild(summary);

  const body = doc.createElement("div");
  body.className = "pl-reasoning__body";
  body.textContent = text;
  details.appendChild(body);

  parent.insertBefore(details, before);
  return { el: details, body, state };
}

function markReasoningDone(state: HTMLElement): void {
  state.textContent = "已完成";
  state.classList.add("is-done");
  state.dataset.state = "done";
}

function appendUsage(el: HTMLElement, turn: ChatTurn): void {
  if (turn.role !== "assistant") return;

  const completion = positiveCount(turn.completionTokens);
  const duration = positiveCount(turn.outputDurationMs);
  const prompt = positiveCount(turn.promptTokens);
  const hit = positiveCount(turn.cacheHitTokens);
  const miss = positiveCount(turn.cacheMissTokens);

  const segments: string[] = [];
  if (completion > 0 && duration > 0) {
    segments.push(`${(completion / (duration / 1000)).toFixed(1)} tok/s`);
  }

  const cacheReported = hit > 0 || miss > 0;
  const cacheDenominator = prompt > 0 ? prompt : hit + miss;
  if (cacheReported && cacheDenominator > 0) {
    const ratio = Math.round((hit / cacheDenominator) * 100);
    segments.push(`缓存 ${ratio}%`);
  }

  if (segments.length === 0) return;

  const usage = el.createDiv({ cls: "pl-msg__usage" });
  usage.textContent = segments.join(" · ");

  const titleParts: string[] = [];
  if (cacheReported) {
    titleParts.push(`输入缓存 ${formatTokens(hit)}`);
    titleParts.push(`输入未缓存 ${formatTokens(miss)}`);
  }
  if (completion > 0) titleParts.push(`输出 ${formatTokens(completion)}`);
  if (titleParts.length > 0) usage.title = titleParts.join(" · ");
}

function positiveCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function formatTokens(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString("en-US");
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp || Date.now());
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function createId(win: Window | null): string {
  const cryptoObj = win?.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function findLastIndex<T>(list: T[], predicate: (item: T) => boolean): number {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (predicate(list[index])) return index;
  }
  return -1;
}

function findLastUserIndex(messages: ChatTurn[]): number {
  return findLastIndex(messages, (turn) => turn.role === "user");
}

function isAbortError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function describeChatError(error: unknown): string {
  if (error instanceof AIError) {
    if (error.code === "aborted") return "已停止生成。";
    if (error.code === "network") return "网络中断，已保留上面的内容。";
    if (error.code === "not-configured") return "尚未配置接口，请前往设置。";
    if (error.status) return `请求失败（${error.status}），请检查接口设置。`;
  }
  return "请求失败，请检查接口设置。";
}
