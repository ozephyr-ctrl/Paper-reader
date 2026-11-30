# Third-party notices

PaperLens is MIT licensed (see `LICENSE`). It builds on the following work:

## PDF.js

- Project: https://github.com/mozilla/pdf.js
- License: Apache License 2.0
- Use: PaperLens calls Obsidian's bundled PDF.js runtime via the public `loadPdfJs()` API.
  The PDF.js text-layer layout rules in the technical section at the end of
  `styles.css` are derived from `pdfjs-dist/web/pdf_viewer.css` (Apache-2.0).
  No PDF.js JavaScript is bundled into `main.js`; the browser test harness uses
  `pdfjs-dist` as a dev dependency only.

## Obsidian sample plugin

- Project: https://github.com/obsidianmd/obsidian-sample-plugin
- License: MIT
- Use: build configuration conventions (esbuild externals, manifest layout).

## Lucide icons

- Project: https://lucide.dev
- License: ISC
- Use: icons are provided by Obsidian's built-in `setIcon()` / Lucide icon set; no icon
  assets are bundled.

## Fonts

The plugin uses the user's Obsidian theme fonts and system serif fallbacks
(Iowan Old Style, Palatino, Songti SC, etc.). No font files are distributed.
