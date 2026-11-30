/**
 * Pure Markdown highlight writeback helper.
 *
 * Obsidian-free: takes the raw note source and a rendered-text selection and
 * wraps/removes the single matching source span in `==…==`, the native
 * Obsidian highlight syntax. All other source bytes are preserved.
 */

export type MarkdownHighlightStatus =
  | "added"
  | "removed"
  | "not-found"
  | "ambiguous";

/** Escape a literal string for use inside a RegExp body. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a whitespace-tolerant matcher from the selected text. Rendered text
 * collapses whitespace, so source line breaks and indentation must still match
 * a single space in the selection.
 */
function buildMatcher(selection: string): RegExp | null {
  const tokens = selection.trim().split(/\s+/);
  if (tokens.length === 0) return null;
  const body = tokens.map(escapeRegExp).join("\\s+");
  return new RegExp(body, "g");
}

/**
 * Toggle a `==highlight==` around the one source span that matches `selection`.
 *
 * Returns the (possibly) modified source plus a status:
 *  - `added` / `removed` when exactly one match was rewritten,
 *  - `not-found` when the selection is empty or absent from the source,
 *  - `ambiguous` when the selection occurs more than once (source untouched).
 */
export function toggleMarkdownHighlight(
  data: string,
  selection: string,
): { data: string; status: MarkdownHighlightStatus } {
  const source = typeof data === "string" ? data : "";
  const selected = typeof selection === "string" ? selection.trim() : "";
  if (!selected) return { data: source, status: "not-found" };

  const matcher = buildMatcher(selected);
  if (!matcher) return { data: source, status: "not-found" };

  const matches: Array<{ start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(source)) !== null) {
    matches.push({ start: match.index, end: match.index + match[0].length });
    if (matches.length > 1) break;
  }

  if (matches.length === 0) return { data: source, status: "not-found" };
  if (matches.length > 1) return { data: source, status: "ambiguous" };

  const { start, end } = matches[0];
  const highlightedBefore = start >= 2 && source.slice(start - 2, start) === "==";
  const highlightedAfter = source.slice(end, end + 2) === "==";

  if (highlightedBefore && highlightedAfter) {
    return {
      data:
        source.slice(0, start - 2) + source.slice(start, end) + source.slice(end + 2),
      status: "removed",
    };
  }

  return {
    data: source.slice(0, start) + "==" + source.slice(start, end) + "==" + source.slice(end),
    status: "added",
  };
}
