# PaperLens — Architecture

A focused Obsidian plugin for reading local PDF papers and Markdown notes with LLM translation and chat.
Small on purpose: no annotation database, no arXiv client, no vector index.

## Product scope (v0.2)

- Open a local PDF or Markdown note in a dedicated reader tab.
  - PDF: continuous scroll, zoom, fit width, page navigation, remembered position.
  - Markdown: paper-like typography via `MarkdownRenderer`, headings/code/tables/callouts, remembered scroll.
- Select text → floating toolbar: **翻译 / 问 AI / 复制** (works in both modes).
- Translation streams from an OpenAI-compatible chat-completions API into a compact popover.
- Right-hand **文档对话** drawer: asks questions against the current document; PDF can scope to the current page, Markdown is whole-note; streaming markdown answers; quote chip for selected text.
- Unified PDF + Markdown picker; Ribbon's first open offers the picker instead of a blank tab.
- Settings: Base URL, API key, model, temperature, streaming toggle, target language, context budget, connection test.
- Recent documents + empty state.

Non-goals: annotations/highlights, arXiv, DOI import, mobile-specific layout work (still strive to not break), multi-provider adapters.

## File map

```
manifest.json / versions.json
esbuild.config.mjs          bundle main.js (pdfjs is provided by Obsidian, not bundled)
styles.css                  production styles (designer-owned aesthetic + technical PDF rules)
src/
  main.ts                   plugin lifecycle, commands, ribbon, file menu, view registration
  types.ts                  shared types, DocumentKind + extension classifiers
  settings.ts               PluginSettingTab
  store.ts                  per-document sessions (position, scroll, chat), debounced persistence
  ai/
    client.ts               OpenAI-compatible streaming client, abort, test connection
    sse.ts                  pure SSE parser (unit-testable)
    prompts.ts              translation + PDF/Markdown document-chat prompts
  pdf/
    engine.ts               configurePdfJs() + load bytes, text extraction, render page + text layer
  reader/
    ReaderView.ts           ItemView shell, PDF/Markdown surfaces, toolbar, chat + popover wiring
    ChatPanel.ts            chat drawer UI + streaming state + markdown rendering
    SelectionPopover.ts     selection toolbar + translation card
  ui/
    DocumentPickerModal.ts  fuzzy picker over PDF + Markdown files
design/
  preview.html              static visual QA (not shipped)
  UI-SPEC.md                DOM/class contract used by implementers
```

## Core interfaces

`PaperLensPlugin` (main.ts) exposes:

```ts
settings: PaperLensSettings;
ai: AIClient;
sessions: SessionStore;
openReader(file: TFile): Promise<void>;
getPaperText(file: TFile, onProgress?): Promise<string>; // cached, capped
```

`ReaderView` owns layout and wires three subsystems:

```ts
new PdfCanvasView(hostEl, doc, {
  onPageChange(page),
  onSelection(info: { text: string; rect: DOMRect } | null),
});
new ChatPanel(plugin, chatEl, chatHost);
new SelectionPopover(plugin, popoverEl, {
  onAskAI(text) => chatHost.quote(text),
});
```

`ChatHost` (implemented by ReaderView) gives chat access to context:

```ts
getTitle(): string;
getCurrentPage(): number;
getCurrentPageText(): string;
getPaperText(): string | null;
quote(text: string): void; // sets quote chip, focuses composer
```

`AIClient` only knows `AIRequestConfig` via a getter, never the plugin instance (avoids cycles):

```ts
streamChat({ messages, signal, onDelta }): Promise<string>;
translate(text, targetLanguage, { signal, onDelta }): Promise<string>;
testConnection(): Promise<void>;
```

## Data flow

1. Open a document → `openReader` creates/reuses a `ReaderView` leaf, restores session. First open with no target shows the welcome state and immediately opens the PDF/Markdown picker.
2. PDF: `configurePdfJs(await loadPdfJs())` injects Obsidian's bundled PDF.js 5.x (worker preconfigured). `loadPdfDocument` parses bytes; `PdfViewer` lazily paints canvases + `TextLayer` overlays. Markdown: `vault.cachedRead` → strip frontmatter for display → `MarkdownRenderer.render`.
3. Selection is native DOM selection: PDF inside `.textLayer`, Markdown inside `.pl-markdown`; normalize text, position popover near the range rect.
4. Translate → `ai.translate` streams deltas into popover; stop = AbortController.
5. Ask AI → chat drawer receives quote; sending builds messages from system + document context + recent turns; stream updates markdown bubble (throttled). PDF uses page scope when asked; Markdown always uses the whole note and no page citations.
6. On page/scroll/message update → `SessionStore` debounced save to `data.json` (cap 40 messages/document).

## Build / distribution

- PDF.js is **not** bundled: the plugin calls Obsidian's public `loadPdfJs()` and injects the module into the engine. This keeps distribution to `main.js` + `styles.css` + `manifest.json`, avoids worker/CSP issues, and works on mobile. `pdfjs-dist` is only a dev dependency for types and the browser test harness.
- `npm run build` = typecheck + production bundle.
- Verification: typecheck; build; a standalone Chromium harness that loads the bundle's PDF module against a real arXiv PDF (render + text selection); static design preview screenshot.

## Risks

- PDF.js version drift: Obsidian currently ships PDF.js 5.x. Feature-detect `TextLayer` vs `renderTextLayer`, and retest when Obsidian updates.
- Obsidian's PDF.js uses optional WASM decoders (JPX/JBIG2) internally; no extra assets are shipped by the plugin.
- LLM endpoint CORS: Obsidian's `fetch` is generally unrestricted desktop; the AI client retries via `requestUrl` (non-streaming) when fetch throws a network error.
- Scanned/image-only PDFs have no text layer; chat/translation then has nothing to read. Documented, not OCR'd.
- Markdown embeds/MathJax can settle asynchronously after render; scroll restoration re-applies at 140/420ms as a pragmatic clamp.
- Markdown is read-only in PaperLens; editing stays in Obsidian's own editor.
