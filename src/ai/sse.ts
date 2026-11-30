/**
 * Minimal, dependency-free Server-Sent Events parser.
 *
 * The parser accepts arbitrarily split string chunks and emits one payload per
 * dispatched event. Multi-line `data:` fields are joined with "\n" as required
 * by the SSE specification. Comment lines and non-data fields are ignored.
 *
 * `[DONE]` is passed through unchanged: deciding when to stop is the client's
 * responsibility, because different OpenAI-compatible providers use it
 * differently.
 */
export function createSSEParser(onData: (payload: string) => void): {
  push(chunk: string): void;
  flush(): void;
} {
  let buffer = "";
  let dataLines: string[] = [];
  let firstChunk = true;

  function dispatch(): void {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n");
    dataLines = [];
    onData(payload);
  }

  function handleLine(line: string): void {
    if (line.length === 0) {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return; // comment / keep-alive

    const colon = line.indexOf(":");
    let field: string;
    let value: string;
    if (colon === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
    }

    // We only need data for chat-completions; ignore event/id/retry.
    if (field === "data") dataLines.push(value);
  }

  /**
   * Consume complete lines from the buffer. A trailing "\r" is buffered until
   * the next chunk (or flush) so that a "\r\n" split across chunks is handled
   * as one line terminator.
   */
  function drain(final: boolean): void {
    let lineStart = 0;
    let i = 0;
    while (i < buffer.length) {
      const ch = buffer[i];
      if (ch !== "\n" && ch !== "\r") {
        i += 1;
        continue;
      }
      if (ch === "\r" && i === buffer.length - 1 && !final) break;

      handleLine(buffer.slice(lineStart, i));
      if (ch === "\r" && buffer[i + 1] === "\n") i += 1;
      lineStart = i + 1;
      i += 1;
    }
    buffer = buffer.slice(lineStart);
  }

  return {
    push(chunk: string): void {
      if (!chunk) return;
      if (firstChunk) {
        firstChunk = false;
        if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
      }
      buffer += chunk;
      drain(false);
    },
    flush(): void {
      drain(true);
      if (buffer.length > 0) {
        const remaining = buffer;
        buffer = "";
        handleLine(remaining);
      }
      dispatch();
    },
  };
}
