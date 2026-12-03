/**
 * Markdown heading extraction for the reader outline.
 *
 * Pure string work: no Obsidian or DOM imports, so the behavior is testable
 * from the smoke harness. Only ATX headings are indexed; fenced and indented
 * code blocks are skipped so commented-out `#` lines never reach the sidebar.
 */

/** One heading found in a note's source. `line` is 1-based. */
export interface OutlineHeading {
  level: number;
  text: string;
  line: number;
}

const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const INDENTED_CODE_RE = /^(?: {4,}|\t)/;

/**
 * `text` is copied into a `.pl-outline__link` button, so it must be the label a
 * reader sees, not the Markdown source: emphasis, code ticks, links, wikilinks
 * and inline HTML are all reduced to their visible text.
 */
export function normalizeHeadingLabel(text: string): string {
  let out = text ?? "";
  // Images first: their `![alt](src)` form must not be read as a link.
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Wikilinks: `[[target|alias]]` → alias, `[[target]]` → target.
  out = out.replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2");
  out = out.replace(/\[\[([^\]]*)\]\]/g, "$1");
  // Markdown links keep only their label.
  out = out.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Inline HTML tags disappear, their contents stay.
  out = out.replace(/<\/?[A-Za-z][^>]*>/g, "");
  // Emphasis / highlight / code markers.
  out = out.replace(/\*{1,3}/g, "");
  out = out.replace(/_{2,}|~~|==|`+/g, "");
  // Single underscores act as emphasis only at word boundaries; identifiers
  // such as `area_fit_t6` keep their underscore.
  out = out.replace(/(^|[\s(（[【])_(?=\S)/g, "$1");
  out = out.replace(
    /([^\s_])_(?=[\s.,;:!?，。；：！？)）\]】]|$)/g,
    "$1",
  );
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Extract the level, visible label and 1-based line of every ATX heading.
 *
 * Matches `#{1,6}` followed by a space or end of line, strips a closing run of
 * `#`s, and ignores lines inside ``` / ~~~ fences and 4-space indented code.
 */
export function parseMarkdownHeadings(source: string): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  const lines = (source ?? "").split(/\r\n|\r|\n/);
  let fence: { char: string; length: number } | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (fence) {
      const closing = FENCE_RE.exec(line);
      if (
        closing &&
        closing[1][0] === fence.char &&
        closing[1].length >= fence.length &&
        /^[ \t]*$/.test(closing[2])
      ) {
        fence = null;
      }
      continue;
    }

    const opening = FENCE_RE.exec(line);
    if (opening) {
      fence = { char: opening[1][0], length: opening[1].length };
      continue;
    }

    if (INDENTED_CODE_RE.test(line)) continue;

    const match = HEADING_RE.exec(line);
    if (!match) continue;

    const level = match[1].length;
    const raw = (match[2] ?? "")
      .replace(/[ \t]+#+[ \t]*$/, "")
      .trim();
    if (!raw || /^#+$/.test(raw)) continue;

    const text = normalizeHeadingLabel(raw);
    if (!text) continue;
    headings.push({ level, text, line: index + 1 });
  }

  return headings;
}
