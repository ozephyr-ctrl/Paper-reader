import {
  App,
  Menu,
  Notice,
  Plugin,
  TFile,
  WorkspaceLeaf,
  loadPdfJs,
  requestUrl,
} from "obsidian";
import { AIClient } from "./ai/client";
import {
  configurePdfJs,
  extractPaperText,
  loadPdfDocument,
} from "./pdf/engine";
import type {
  PaperSession,
  PaperLensSettings,
  ReasoningEffort,
  StoredData,
} from "./types";
import {
  DEFAULT_SETTINGS,
  documentKindFor,
  isSupportedFile,
} from "./types";
import { SessionStore } from "./store";
import { ReaderView, VIEW_TYPE_PAPER_LENS } from "./reader/ReaderView";
import { PaperLensSettingTab } from "./settings";
import { DocumentPickerModal } from "./ui/DocumentPickerModal";

export { VIEW_TYPE_PAPER_LENS as VIEW_TYPE };

const SECRET_ID = "paper-lens-api-key";
const PAPER_TEXT_CACHE_LIMIT = 3;

const TARGET_LANGUAGES = ["简体中文", "繁體中文", "English", "日本語"];

const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "default",
  "low",
  "medium",
  "high",
  "max",
];

/** Coerce a persisted value into a supported reasoning effort. */
export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  return typeof value === "string" &&
    (REASONING_EFFORTS as readonly string[]).includes(value)
    ? (value as ReasoningEffort)
    : "default";
}

export interface RecentPaper {
  file: TFile;
  session: PaperSession;
}

/**
 * PaperLens plugin shell: lifecycle, commands, the reader view and the shared
 * services it needs (AI client, session store, PDF text cache).
 */
export default class PaperLensPlugin extends Plugin {
  settings: PaperLensSettings = { ...DEFAULT_SETTINGS };
  ai!: AIClient;
  sessions!: SessionStore;

  private data: StoredData = { settings: {}, sessions: {} };
  private secretStorageAvailable = true;

  private readonly paperTextCache = new Map<string, string>();
  private readonly paperTextPending = new Map<string, Promise<string>>();

  async onload(): Promise<void> {
    await this.loadSettings();

    this.ai = new AIClient(
      () => ({
        baseUrl: this.settings.apiBaseUrl,
        apiKey: this.settings.apiKey,
        model: this.settings.model,
        temperature: this.settings.temperature,
        stream: this.settings.stream,
        reasoningEffort: this.settings.reasoningEffort,
      }),
      {
        requestUrlFallback: async ({ url, headers, body }) => {
          const response = await requestUrl({
            url,
            method: "POST",
            headers,
            body,
            throw: false,
          });
          return response.text;
        },
      },
    );

    try {
      configurePdfJs((await loadPdfJs()) as typeof import("pdfjs-dist"));
    } catch (error) {
      console.error("PaperLens: failed to load PDF.js", error);
      new Notice("PDF 引擎加载失败，请升级 Obsidian 后重试。");
    }

    this.registerView(
      VIEW_TYPE_PAPER_LENS,
      (leaf: WorkspaceLeaf) => new ReaderView(leaf, this),
    );

    this.addRibbonIcon("book-open", "打开 PaperLens", () => {
      void this.openReader();
    });

    this.addCommand({
      id: "open-reader",
      name: "打开阅读器",
      callback: () => {
        void this.openReader();
      },
    });

    this.addCommand({
      id: "open-document",
      name: "选择文件…",
      callback: () => this.openDocumentPicker(),
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: Menu, file) => {
        if (file instanceof TFile && isSupportedFile(file)) {
          menu.addItem((item) => {
            item
              .setTitle("在 PaperLens 中打开")
              .setIcon("book-open")
              .onClick(() => {
                void this.openReader(file);
              });
          });
        }
      }),
    );

    this.addSettingTab(new PaperLensSettingTab(this.app, this));

    if (this.shouldPersistSettings()) {
      try {
        await this.persistData();
      } catch (error) {
        console.error("PaperLens: failed to persist migrated settings", error);
      }
    }
  }

  onunload(): void {
    this.sessions?.flush();
    this.paperTextCache.clear();
    this.paperTextPending.clear();
  }

  /* ---------------------------------------------------------------------- */
  /* Settings / persistence                                                  */
  /* ---------------------------------------------------------------------- */

  private async loadSettings(): Promise<void> {
    const loaded: unknown = await this.loadData();
    const raw =
      loaded && typeof loaded === "object"
        ? (loaded as Partial<StoredData>)
        : null;
    const storedSettings: Partial<PaperLensSettings> = raw?.settings ?? {};
    const storedSessions = raw?.sessions ?? {};

    this.data = { settings: storedSettings, sessions: storedSessions };
    this.settings = { ...DEFAULT_SETTINGS, ...storedSettings, apiKey: "" };

    if (!TARGET_LANGUAGES.includes(this.settings.targetLanguage)) {
      this.settings.targetLanguage = "简体中文";
    }
    const turns = this.settings.historyTurns;
    this.settings.historyTurns =
      typeof turns === "number" && Number.isFinite(turns)
        ? Math.min(20, Math.max(0, Math.round(turns)))
        : 8;
    if (typeof this.settings.systemPrompt !== "string") {
      this.settings.systemPrompt = "";
    }
    const chatWidthPercent = this.settings.chatWidthPercent;
    this.settings.chatWidthPercent =
      typeof chatWidthPercent === "number" && Number.isFinite(chatWidthPercent)
        ? Math.min(100, Math.max(0, Math.round(chatWidthPercent)))
        : 30;
    this.settings.reasoningEffort = normalizeReasoningEffort(
      this.settings.reasoningEffort,
    );
    // Outline defaults to open; only an explicit `false` closes it.
    this.settings.outlineOpen = storedSettings.outlineOpen !== false;

    const legacyKey =
      typeof storedSettings.apiKey === "string" ? storedSettings.apiKey : "";
    const secretKey = this.readSecretKey();

    if (!secretKey && legacyKey) {
      // Migrate the key written by older builds into SecretStorage.
      this.storeSecretKey(legacyKey);
      this.settings.apiKey = legacyKey;
    } else {
      this.settings.apiKey = secretKey || legacyKey;
    }

    this.sessions = new SessionStore(this.data, () => {
      void this.persistData();
    });
  }

  private readSecretKey(): string {
    try {
      const value = this.app.secretStorage.getSecret(SECRET_ID);
      this.secretStorageAvailable = true;
      return value ?? "";
    } catch {
      this.secretStorageAvailable = false;
      return "";
    }
  }

  private storeSecretKey(key: string): void {
    try {
      this.app.secretStorage.setSecret(SECRET_ID, key);
      this.secretStorageAvailable = true;
    } catch {
      this.secretStorageAvailable = false;
    }
  }

  private shouldPersistSettings(): boolean {
    if (!this.secretStorageAvailable) return false;
    const stored: Partial<PaperLensSettings> = this.data.settings;
    return typeof stored.apiKey === "string" && stored.apiKey.length > 0;
  }

  async saveSettings(): Promise<void> {
    this.storeSecretKey(this.settings.apiKey);
    await this.persistData();
  }

  private async persistData(): Promise<void> {
    const settings: Partial<PaperLensSettings> = {
      ...this.settings,
      apiKey: this.secretStorageAvailable ? "" : this.settings.apiKey,
    };
    this.data.settings = settings;
    if (this.sessions) {
      this.data.sessions = this.sessions.toJSON();
    }
    await this.saveData(this.data);
  }

  /* ---------------------------------------------------------------------- */
  /* Reader entry points                                                     */
  /* ---------------------------------------------------------------------- */

  async openReader(file?: TFile): Promise<void> {
    if (file && !isSupportedFile(file)) {
      new Notice("请选择 PDF 或 Markdown 文件。");
      return;
    }

    let leaf: WorkspaceLeaf | null = null;
    for (const candidate of this.app.workspace.getLeavesOfType(
      VIEW_TYPE_PAPER_LENS,
    )) {
      try {
        await candidate.loadIfDeferred();
      } catch {
        /* ignore a leaf that cannot be restored */
      }
      if (candidate.view instanceof ReaderView) {
        leaf = candidate;
        break;
      }
    }

    // Summoning the reader without a target document must not wipe the
    // document that is already open in it, and never auto-opens the picker.
    // If the tab is still on the welcome state, the user can pick from there.
    if (!file && leaf) {
      await this.app.workspace.revealLeaf(leaf);
      return;
    }

    if (!leaf) {
      leaf = this.app.workspace.getLeaf("tab");
      await this.app.workspace.revealLeaf(leaf);
      await leaf.setViewState({
        type: VIEW_TYPE_PAPER_LENS,
        active: true,
        state: { file: file?.path ?? null },
      });
      await this.app.workspace.revealLeaf(leaf);
      return;
    }

    // Activate the leaf before restoring state so Markdown's reading-view
    // renderer queues its first draw on a visible surface (Obsidian 1.14.x
    // otherwise can leave a blank preview with no error).
    await this.app.workspace.revealLeaf(leaf);
    await leaf.setViewState({
      type: VIEW_TYPE_PAPER_LENS,
      active: true,
      state: { file: file?.path ?? null },
    });
    await this.app.workspace.revealLeaf(leaf);
  }

  openDocumentPicker(): void {
    new DocumentPickerModal(this.app, (file) => {
      void this.openReader(file);
    }).open();
  }

  openSettings(): void {
    const appWithSettings = this.app as App & {
      setting?: { openTabById(id: string): void };
    };
    appWithSettings.setting?.openTabById(this.manifest.id);
  }

  /** Push the persisted chat width into every open reader view. */
  applyChatWidth(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PAPER_LENS)) {
      if (leaf.view instanceof ReaderView) {
        leaf.view.applyChatWidth();
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Paper text                                                              */
  /* ---------------------------------------------------------------------- */

  async getPaperText(
    file: TFile,
    onProgress?: (done: number, total: number) => void,
  ): Promise<string> {
    const key = this.paperTextKey(file);
    const cached = this.paperTextCache.get(key);
    if (cached !== undefined) {
      // Refresh LRU position.
      this.paperTextCache.delete(key);
      this.paperTextCache.set(key, cached);
      return cached;
    }

    const pending = this.paperTextPending.get(key);
    if (pending) return pending;

    const promise = (async () => {
      if (documentKindFor(file) === "markdown") {
        return await this.app.vault.cachedRead(file);
      }
      const buffer = await this.app.vault.readBinary(file);
      const doc = await loadPdfDocument(buffer);
      try {
        return await extractPaperText(doc, onProgress);
      } finally {
        try {
          await doc.destroy();
        } catch (error) {
          console.error("PaperLens: failed to destroy PDF document", error);
        }
      }
    })();

    this.paperTextPending.set(key, promise);
    try {
      const text = await promise;
      this.cachePaperText(file, text);
      return text;
    } finally {
      this.paperTextPending.delete(key);
    }
  }

  cachePaperText(file: TFile, text: string): void {
    const key = this.paperTextKey(file);
    this.paperTextCache.set(key, text);
    while (this.paperTextCache.size > PAPER_TEXT_CACHE_LIMIT) {
      const oldest = this.paperTextCache.keys().next().value;
      if (oldest === undefined) break;
      this.paperTextCache.delete(oldest);
    }
  }

  private paperTextKey(file: TFile): string {
    return `${file.path}::${file.stat.mtime}`;
  }

  getRecentPapers(limit: number): RecentPaper[] {
    const result: RecentPaper[] = [];
    for (const session of this.sessions.recent(Math.max(limit * 4, limit))) {
      const abstract = this.app.vault.getAbstractFileByPath(session.filePath);
      if (
        abstract instanceof TFile &&
        isSupportedFile(abstract) &&
        abstract.path === session.filePath
      ) {
        result.push({ file: abstract, session });
        if (result.length >= limit) break;
      }
    }
    return result;
  }
}

