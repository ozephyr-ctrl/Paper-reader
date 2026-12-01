/**
 * Pure Markdown highlight writeback helper.
 *
 * Obsidian-free: takes the raw note source and a rendered-text selection and
 * wraps/removes the single matching source span in `==…==`, the native
 * Obsidian highlight syntax. All other source bytes are preserved.
 *
 * The selection comes from the reading view, so it is *visible* text: inline
 * Markdown markers are gone, HTML entities are decoded and whitespace is
 * collapsed. To locate it we project the source once into visible text while
 * keeping a per-character map back to the original byte range, match the
 * normalized selection against that projection, then widen the span over any
 * inline delimiters that sit exactly on its edges.
 */

export type MarkdownHighlightStatus =
  | "added"
  | "removed"
  | "not-found"
  | "ambiguous";

/** Two-character formatting delimiters that render as nothing. */
const FORMAT_DELIMITERS = ["**", "__", "~~", "=="] as const;

/**
 * Delimiters that may be swallowed when they sit on both edges of a match.
 * `==` is deliberately absent: existing highlights are handled by the toggle
 * step instead of being absorbed into the span.
 */
const INLINE_DELIMITERS = ["**", "__", "~~", "`"] as const;

const NAMED_ENTITIES: ReadonlyArray<readonly [string, string]> = [
  ["&amp;", "&"],
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&quot;", '"'],
  ["&#39;", "'"],
  ["&nbsp;", "\u00a0"],
  ["&times;", "\u00d7"],
  ["&mdash;", "\u2014"],
  ["&ndash;", "\u2013"],
  ["&hellip;", "\u2026"],
];

const WHITESPACE = /\s/;

function isWhitespace(character: string): boolean {
  return WHITESPACE.test(character);
}

function isDecimalDigit(character: string): boolean {
  return character >= "0" && character <= "9";
}

function isHexDigit(character: string): boolean {
  return (
    isDecimalDigit(character) ||
    (character >= "a" && character <= "f") ||
    (character >= "A" && character <= "F")
  );
}

interface EntityMatch {
  value: string;
  length: number;
}

/** Decode one HTML entity starting at `index`, or return null. */
function matchEntity(source: string, index: number): EntityMatch | null {
  for (const [token, value] of NAMED_ENTITIES) {
    if (source.startsWith(token, index)) {
      return { value, length: token.length };
    }
  }

  if (!source.startsWith("&#", index)) return null;

  let cursor = index + 2;
  let hex = false;
  if (source[cursor] === "x" || source[cursor] === "X") {
    hex = true;
    cursor += 1;
  }

  const digitsStart = cursor;
  while (cursor < source.length) {
    const character = source[cursor];
    if (hex ? !isHexDigit(character) : !isDecimalDigit(character)) break;
    cursor += 1;
  }

  if (cursor === digitsStart || source[cursor] !== ";") return null;

  const codePoint = Number.parseInt(
    source.slice(digitsStart, cursor),
    hex ? 16 : 10,
  );
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return null;
  }

  return { value: String.fromCodePoint(codePoint), length: cursor + 1 - index };
}

interface Projection {
  /** Visible text, with formatting markers and entities resolved. */
  visible: string;
  /** Source index where each visible character starts. */
  starts: number[];
  /** Source index just past each visible character (entities span all bytes). */
  ends: number[];
}

/**
 * Project markdown source to the text a reader would see, keeping a byte map
 * for every visible character.
 */
function project(source: string): Projection {
  const characters: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];

  const push = (value: string, start: number, end: number): void => {
    if (isWhitespace(value)) {
      const last = characters.length - 1;
      if (last >= 0 && characters[last] === " ") {
        ends[last] = end;
        return;
      }
      characters.push(" ");
      starts.push(start);
      ends.push(end);
      return;
    }
    characters.push(value);
    starts.push(start);
    ends.push(end);
  };

  let index = 0;
  while (index < source.length) {
    const character = source[index];

    // Backslash escapes render the escaped character without the backslash.
    if (character === "\\" && index + 1 < source.length) {
      const escaped = source[index + 1];
      if (escaped === "*" || escaped === "_" || escaped === "`" || escaped === "\\") {
        push(escaped, index + 1, index + 2);
        index += 2;
        continue;
      }
    }

    let skipped = false;
    for (const delimiter of FORMAT_DELIMITERS) {
      if (source.startsWith(delimiter, index)) {
        index += delimiter.length;
        skipped = true;
        break;
      }
    }
    if (skipped) continue;

    // Inline code spans use a single backtick; strip it as well. Single `*`
    // and `_` are intentionally kept so identifiers stay intact.
    if (character === "`") {
      index += 1;
      continue;
    }

    const entity = matchEntity(source, index);
    if (entity) {
      // `visible` is indexed by UTF-16 code unit, so an astral entity (e.g.
      // `&#x1F600;`) must push one map entry per code unit; otherwise every
      // later index would shift by one.
      for (let unit = 0; unit < entity.value.length; unit += 1) {
        push(entity.value[unit], index, index + entity.length);
      }
      index += entity.length;
      continue;
    }

    if (isWhitespace(character)) {
      let cursor = index + 1;
      while (cursor < source.length && isWhitespace(source[cursor])) cursor += 1;
      push(" ", index, cursor);
      index = cursor;
      continue;
    }

    push(character, index, index + 1);
    index += 1;
  }

  return { visible: characters.join(""), starts, ends };
}

/** Collapse whitespace the same way for the rendered selection. */
function normalizeSelection(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Up to two occurrence offsets of `needle` in `haystack`. */
function findOccurrences(haystack: string, needle: string): number[] {
  const occurrences: number[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    occurrences.push(at);
    if (occurrences.length > 1) break;
    from = at + 1;
  }
  return occurrences;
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
  const needle = normalizeSelection(typeof selection === "string" ? selection : "");
  if (!needle) return { data: source, status: "not-found" };

  const projection = project(source);
  const occurrences = findOccurrences(projection.visible, needle);
  if (occurrences.length === 0) return { data: source, status: "not-found" };
  if (occurrences.length > 1) return { data: source, status: "ambiguous" };

  const first = occurrences[0];
  const last = first + needle.length - 1;
  let start = projection.starts[first];
  let end = projection.ends[last];

  // Widen over formatting delimiters sitting exactly on both edges, so a
  // selection made from rendered text also captures the markers that produced
  // it (e.g. `**bold**` or a single-backtick code span).
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const delimiter of INLINE_DELIMITERS) {
      const beforeMatches =
        start >= delimiter.length &&
        source.slice(start - delimiter.length, start) === delimiter;
      const afterMatches = source.slice(end, end + delimiter.length) === delimiter;
      if (beforeMatches && afterMatches) {
        start -= delimiter.length;
        end += delimiter.length;
        expanded = true;
        break;
      }
    }
  }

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
