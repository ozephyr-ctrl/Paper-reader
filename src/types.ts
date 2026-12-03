/** How much reasoning the provider should spend before answering.
 * `"default"` leaves the decision entirely to the model/provider. */
export type ReasoningEffort = "default" | "low" | "medium" | "high" | "max";

export interface PaperLensSettings {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  stream: boolean;
  targetLanguage: string;
  maxContextChars: number;
  historyTurns: number;
  systemPrompt: string;
  /** Chat drawer width as a percentage (0–100) of the reader width. */
  chatWidthPercent: number;
  /** Requested reasoning effort; only sent to providers that support it. */
  reasoningEffort: ReasoningEffort;
  /** Whether the document outline sidebar is expanded. */
  outlineOpen: boolean;
}

export const DEFAULT_SETTINGS: PaperLensSettings = {
  apiBaseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "gpt-4o-mini",
  temperature: 0.3,
  stream: true,
  targetLanguage: "简体中文",
  maxContextChars: 24000,
  historyTurns: 8,
  systemPrompt: "",
  chatWidthPercent: 30,
  reasoningEffort: "default",
  outlineOpen: true,
};

export const MAX_STORED_MESSAGES = 40;

export type ChatRole = "user" | "assistant";

/** Documents the reader can open. PDFs render through the PDF engine; Markdown
 * notes render through Obsidian's MarkdownRenderer. */
export type DocumentKind = "pdf" | "markdown";

/** Classify a vault file by extension. Returns null for unsupported files. */
export function documentKindFor(file: { extension: string }): DocumentKind | null {
  const extension = (file.extension ?? "").toLowerCase();
  if (extension === "pdf") return "pdf";
  if (extension === "md" || extension === "markdown") return "markdown";
  return null;
}

export function isSupportedFile(file: { extension: string }): boolean {
  return documentKindFor(file) !== null;
}

export interface ChatTurn {
  id: string;
  role: ChatRole;
  content: string;
  quote?: string;
  page?: number;
  createdAt: number;
  /** Streamed reasoning/thinking text for assistant turns. */
  reasoning?: string;
  /** DeepSeek prompt-cache hit tokens for this request. */
  cacheHitTokens?: number;
  /** DeepSeek prompt-cache miss tokens for this request. */
  cacheMissTokens?: number;
  /** Prompt tokens reported by the provider for this request. */
  promptTokens?: number;
  /** Completion tokens reported by the provider for this request. */
  completionTokens?: number;
  /** Time from the first streamed token to the end of the answer, in ms. */
  outputDurationMs?: number;
  /** User turn was sent while the 追问 (follow-up) toggle was on. */
  followUp?: boolean;
}

/** Normalized (0..1) highlight rectangle within a PDF page box. */
export interface PdfHighlightRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** All highlight rectangles that fall on one PDF page. */
export interface PdfHighlightPage {
  page: number;
  rects: PdfHighlightRect[];
}

/** A stored highlight: geometry per page plus the selected text. */
export interface PdfHighlight {
  id: string;
  pages: PdfHighlightPage[];
  text: string;
  createdAt: number;
}

export interface PaperSession {
  filePath: string;
  kind?: DocumentKind;
  title?: string;
  lastPage: number;
  scrollTop: number;
  messages: ChatTurn[];
  updatedAt: number;
  highlights?: PdfHighlight[];
}

export interface StoredData {
  settings: Partial<PaperLensSettings>;
  sessions: Record<string, PaperSession>;
}

export interface AIRequestConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  stream: boolean;
  reasoningEffort: ReasoningEffort;
}

export interface AIMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface AIUsage {
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
}

export interface StreamChatOptions {
  messages: AIMessage[];
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
  onUsage?: (usage: AIUsage) => void;
  temperature?: number;
}

export type ChatScope = "paper" | "page";

export interface SelectionInfo {
  text: string;
  rect: DOMRect;
  page?: number;
}
