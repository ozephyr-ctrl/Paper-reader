# Implementation contract (v0.1)

Four code lanes. Only touch the files listed under your lane. Shared types live in `src/types.ts` (orchestrator-owned). If a type change is unavoidable, report it instead of editing.

## Lane A — PDF engine (`src/pdf/engine.ts`, `src/pdf/engine.test` harness)

No Obsidian imports. Must work in a plain browser.

```ts
import type { PDFDocumentProxy } from "pdfjs-dist";

export function configurePdfJs(pdfjs: typeof import("pdfjs-dist")): void; // idempotent; host calls with loadPdfJs()
export interface PdfMeta { pageCount: number; title: string | null; }

export async function loadPdfDocument(data: ArrayBuffer): Promise<PDFDocumentProxy>;
export async function extractPaperText(
  doc: PDFDocumentProxy,
  onProgress?: (done: number, total: number) => void,
): Promise<string>; // pages joined as "\n\n[第 n 页]\n\n" + text

export interface PdfViewerCallbacks {
  onPageChange(page: number): void;
  onSelectionChange(selection: { text: string; rect: DOMRect; page?: number } | null): void;
  onReady(meta: PdfMeta): void;
  onProgress(ratio: number): void; // 0..1 reading progress
  onError?(error: Error): void;
}

export class PdfViewer {
  constructor(container: HTMLElement, doc: PDFDocumentProxy, callbacks: PdfViewerCallbacks);
  render(): Promise<void>;                    // page shells immediately, lazy paint visible ±1
  setZoom(factor: number): Promise<void>;     // 1 = fit width; clamp 0.5..2.5; re-layout + repaint
  fitWidth(): Promise<void>;                  // factor = 1
  getZoom(): number;
  goToPage(page: number): void;               // scroll into view
  getCurrentPage(): number;
  getPageText(page: number): Promise<string>;
  getScrollTop(): number;
  getScrollRatio(): number;                   // 0..1
  restoreScroll(top: number): void;
  destroy(): void;                            // cancel tasks, observers, clear DOM
}
```

Worker: none. Keep `pdfjs-dist` imports type-only; the host calls `configurePdfJs(await loadPdfJs())` once. Feature-detect `TextLayer` (v5) vs `renderTextLayer` (v4). The browser harness passes `node_modules/pdfjs-dist` explicitly to `configurePdfJs`.

Rendering requirements:
- `.pl-page[data-page]` → `<canvas>` + `.textLayer`, plus `.pl-page__skeleton` until painted. Page width = min(available width, 720px) at zoom 1 (fit width); page element width = viewport width * scale. Use `--total-scale-factor` = viewport.scale and `--scale-round-x/y: 1px` on each page (PDF.js 5/6 TextLayer depends on it). Canvas backing store uses devicePixelRatio, CSS size = viewport size. Render transform `[dpr,0,0,dpr,0,0]`.
- Include the minimum PDF.js text-layer CSS rules (from `node_modules/pdfjs-dist/web/pdf_viewer.css` `.textLayer` section) appended to the **end** of `styles.css` under a clear comment, scoped under `.pl-reader .pl-page .textLayer`. Do not alter designer rules; only append the technical block. Preserve selection (`user-select:text`, transparent color, positioned spans).
- Lazy: placeholders with A4 aspect ratio from page 1; IntersectionObserver with rootMargin ~600px; paint pages near viewport; unpainted pages keep skeleton. Cancel in-flight `RenderTask` when zoom changes.
- Current page: page whose midpoint is nearest viewport center; fire onPageChange only on change; progress = scroll ratio.
- Selection: listen `mouseup` + `selectionchange` on container with debounce; if collapsed/outside page → `onSelectionChange(null)`. Normalize whitespace (newlines → spaces, collapse). Ignore selections > 6000 chars (still callback with full text; UI truncates). `Page` number from closest `.pl-page[data-page]`. Rect from `range.getBoundingClientRect()`.
- Zoom: scale = fitScale * factor where fitScale = (available width) / page1 width at scale 1. `setZoom` updates all page shells and repaints visible. `ResizeObserver` on container: if at fit mode, recompute scale; debounce.
- Restore scroll: `restoreScroll(top)` after layout; if 0 use lastPage.
- Page text cache implemented internally; `getPageText` strips extra whitespace and joins items with spaces/newlines on y changes.
- `destroy` must not call `doc.destroy()` (ReaderView owns the document).

Smoke test: extend `tools/pdf-smoke/` (entry/build/index already exist) to import the real engine and inject a PDF.js module, render, extract text with page markers, select text and assert non-empty. Add `tools/pdf-smoke/run-test.mjs` output assertions. Provide a short report of what passed.

## Lane B — AI + store (`src/ai/sse.ts`, `src/ai/client.ts`, `src/ai/prompts.ts`, `src/store.ts`, tests under `tools/ai-smoke/`)

`src/ai/sse.ts`:
```ts
export function createSSEParser(onData: (payload: string) => void): {
  push(chunk: string): void;
  flush(): void;
};
```
Handle CRLF, multi-line `data:` payloads, comments, split chunks, `[DONE]`. Pure, no fetch.

`src/ai/client.ts`:
```ts
import type { AIMessage, AIRequestConfig, StreamChatOptions } from "../types";

export class AIError extends Error {
  status?: number;
  code?: "not-configured" | "http" | "network" | "parse" | "aborted" | "empty";
}

export class AIClient {
  constructor(getConfig: () => AIRequestConfig, deps?: {
    fetchImpl?: typeof fetch;
    requestUrlFallback?: (req: { url: string; headers: Record<string,string>; body: string }) => Promise<string>;
  });
  isConfigured(): boolean;
  translate(text: string, targetLanguage: string, opts?: { signal?: AbortSignal; onDelta?: (d: string) => void }): Promise<string>;
  chat(messages: AIMessage[], opts?: { signal?: AbortSignal; onDelta?: (d: string) => void; temperature?: number }): Promise<string>;
  testConnection(): Promise<string>; // returns model id
}
```
- URL join robust: trim trailing `/`; if it already ends with `/chat/completions` keep; else append `/chat/completions`. If base has no `/v1`, still just append (user's responsibility).
- Headers `Authorization: Bearer`, `Content-Type: application/json`.
- Streaming when config.stream true; `onDelta` invoked per delta; resolve full text. If response is JSON despite stream, parse `choices[0].message.content` and emit once. If stream true but no onDelta, still accumulate.
- SSE from `response.body.getReader()` + TextDecoder streaming.
- Non-2xx: read text, throw AIError with status and safe provider message (truncate 500).
- Abort: map AbortError to AIError code `aborted`.
- Network TypeError: if `requestUrlFallback` exists, retry non-streaming once; else throw `network`. Do **not** import Obsidian in this file.
- `testConnection` uses non-streaming, `max_tokens: 1`, messages `[{role:"user",content:"ping"}]`; returns configured model.
- Empty model/key/base → code `not-configured` with Chinese-friendly message in UI, English here.

`src/ai/prompts.ts`:
```ts
export function buildTranslateMessages(text: string, targetLanguage: string): AIMessage[];
export interface PaperChatInput {
  title: string; pageCount: number; currentPage: number;
  pageText: string; paperText: string | null;
  quote?: string; scope: "paper" | "page";
  history: { role: "user" | "assistant"; content: string }[];
  question: string; maxContextChars: number;
}
export function buildPaperChatMessages(input: PaperChatInput): AIMessage[];
```
- Translate: academic translator, preserve formulas/citations/terms/paragraphs, output translation only, target language.
- Chat: assistant answers in question's language; grounded in context; page citations when page markers exist; admits missing info; concise markdown. Include page markers from extracted text. Context trim: if over budget, keep first ~70% + last ~30%, insert `\n\n[…中间内容已省略…]\n\n`; always prefix title/pages. Page scope uses `pageText`. Quote wrapped in `<quote>` with page label. History last 8 turns, each capped 4000 chars, excluding the current question (passed separately). Budget applies to paper context, not history.
- Keep prompts in English (better model compliance), instructions say respond in user's language.

`src/store.ts`:
```ts
export class SessionStore {
  constructor(data: { sessions: Record<string, PaperSession> }, save: () => void, now?: () => number);
  get(filePath: string): PaperSession; // creates default
  patch(filePath: string, patch: Partial<Omit<PaperSession,"filePath">>): void;
  setMessages(filePath: string, messages: ChatTurn[]): void; // caps MAX_STORED_MESSAGES
  recent(limit: number): PaperSession[];
  toJSON(): Record<string, PaperSession>;
}
```
Debounced save (600ms) using `window.setTimeout`; flush method `flush()`; no Obsidian import. Cap messages last 40, cap each message 20000 chars, cap sessions at 60 most recent (drop oldest) to keep data.json small.

Tests `tools/ai-smoke/` with plain Node:
- SSE split across chunks, CRLF, multiline, [DONE].
- Prompt builder budget/citations/quote.
- AI client using a fake `fetchImpl` returning a ReadableStream SSE; assert deltas + accumulated text; non-stream JSON path; HTTP error; abort.
- Store cap/recent/patch.
Add an npm script `test:ai` if convenient (edit package.json only with orchestrator permission).

Report: files, public exports, test command/results, deviations.

## Lane C — Obsidian shell/UI (later, after research): main.ts, settings.ts, reader/*, README
## Lane D — design: styles.css (done), preview, polish.
