import type {
  AIMessage,
  AIRequestConfig,
  AIUsage,
  ReasoningEffort,
  StreamChatOptions,
} from "../types";
import { buildTranslateMessages } from "./prompts";
import { createSSEParser } from "./sse";

type AIErrorCode = "not-configured" | "http" | "network" | "parse" | "aborted" | "empty";

export class AIError extends Error {
  status?: number;
  code?: AIErrorCode;

  constructor(
    message: string,
    opts: { status?: number; code?: AIErrorCode; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "AIError";
    this.status = opts.status;
    this.code = opts.code;
    if (opts.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = opts.cause;
    }
  }
}

interface AIClientDeps {
  fetchImpl?: typeof fetch;
  requestUrlFallback?: (req: {
    url: string;
    headers: Record<string, string>;
    body: string;
  }) => Promise<string>;
}

interface ChatOptions {
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
  onUsage?: (usage: AIUsage) => void;
  temperature?: number;
}

interface RequestFlags {
  forceNonStream?: boolean;
  maxTokens?: number;
  allowEmpty?: boolean;
}

/**
 * Small OpenAI-compatible chat-completions client.
 *
 * No Obsidian imports: the host passes an optional `requestUrl` fallback for
 * environments where `fetch` is blocked. Configuration is read through a getter
 * on every call so settings changes take effect without recreating the client.
 */
export class AIClient {
  private readonly getConfig: () => AIRequestConfig;
  private readonly deps: AIClientDeps;

  constructor(getConfig: () => AIRequestConfig, deps: AIClientDeps = {}) {
    this.getConfig = getConfig;
    this.deps = deps;
  }

  isConfigured(): boolean {
    const config = this.getConfig();
    return isConfigured(config);
  }

  async translate(
    text: string,
    targetLanguage: string,
    opts: { signal?: AbortSignal; onDelta?: (delta: string) => void } = {},
  ): Promise<string> {
    if (!text || text.trim().length === 0) {
      throw new AIError("There is no text to translate.", { code: "empty" });
    }
    return this.complete(buildTranslateMessages(text, targetLanguage), opts, {});
  }

  async chat(messages: AIMessage[], opts: ChatOptions = {}): Promise<string> {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new AIError("No chat messages were provided.", { code: "empty" });
    }
    return this.complete(messages, opts, {});
  }

  /** Convenience alias matching the architecture document. */
  streamChat(opts: StreamChatOptions): Promise<string> {
    return this.chat(opts.messages, {
      signal: opts.signal,
      onDelta: opts.onDelta,
      onReasoningDelta: opts.onReasoningDelta,
      onUsage: opts.onUsage,
      temperature: opts.temperature,
    });
  }

  async testConnection(): Promise<string> {
    const config = this.getConfig();
    this.ensureConfigured(config);
    await this.complete([{ role: "user", content: "ping" }], { temperature: 0 }, {
      forceNonStream: true,
      maxTokens: 1,
      allowEmpty: true,
    });
    return config.model;
  }

  private async complete(
    messages: AIMessage[],
    opts: ChatOptions,
    flags: RequestFlags,
  ): Promise<string> {
    const config = this.getConfig();
    this.ensureConfigured(config);

    const temperature =
      typeof opts.temperature === "number" ? opts.temperature : config.temperature;
    const stream = flags.forceNonStream ? false : config.stream !== false;

    const body: Record<string, unknown> = {
      model: config.model,
      messages,
      temperature,
      stream,
    };
    if (typeof flags.maxTokens === "number") body.max_tokens = flags.maxTokens;
    if (stream && supportsStreamUsage(config.baseUrl)) {
      body.stream_options = { include_usage: true };
    }
    applyReasoningEffort(body, config.baseUrl, config.reasoningEffort);

    const fallbackBody: Record<string, unknown> = { ...body, stream: false };
    delete fallbackBody.stream_options;

    const url = joinChatCompletionsUrl(config.baseUrl);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
      Accept: stream ? "text/event-stream" : "application/json",
    };

    try {
      return await this.perform({
        url,
        headers,
        body: JSON.stringify(body),
        fallbackBody: JSON.stringify(fallbackBody),
        stream,
        opts,
        allowEmpty: Boolean(flags.allowEmpty),
      });
    } catch (err) {
      throw this.normalizeError(err, opts.signal);
    }
  }

  private async perform(args: {
    url: string;
    headers: Record<string, string>;
    body: string;
    fallbackBody: string;
    stream: boolean;
    opts: ChatOptions;
    allowEmpty: boolean;
  }): Promise<string> {
    const { url, headers, body, fallbackBody, stream, opts, allowEmpty } = args;

    if (opts.signal?.aborted) {
      throw new AIError("Request aborted.", { code: "aborted" });
    }

    const fetchImpl = this.deps.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
    if (!fetchImpl) {
      throw new AIError("Network request failed: fetch is not available.", { code: "network" });
    }

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body,
        signal: opts.signal,
      });
    } catch (err) {
      if (isAbortError(err) || opts.signal?.aborted) {
        throw new AIError("Request aborted.", { code: "aborted", cause: err });
      }
      if (err instanceof TypeError && this.deps.requestUrlFallback) {
        return this.requestThroughFallback(url, headers, fallbackBody, opts, allowEmpty);
      }
      throw err;
    }

    if (!response.ok) {
      throw await httpError(response);
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const isJsonResponse =
      contentType.includes("application/json") || contentType.includes("+json");

    if (stream && !isJsonResponse && response.body) {
      return this.consumeStream(response.body, opts, allowEmpty);
    }

    const raw = await response.text();
    return this.parseJsonResponse(raw, opts, allowEmpty);
  }

  private async requestThroughFallback(
    url: string,
    headers: Record<string, string>,
    body: string,
    opts: ChatOptions,
    allowEmpty: boolean,
  ): Promise<string> {
    const fallback = this.deps.requestUrlFallback;
    if (!fallback) {
      throw new AIError("Network request failed.", { code: "network" });
    }

    let raw: string;
    try {
      raw = await fallback({
        url,
        headers: { ...headers, Accept: "application/json" },
        body,
      });
    } catch (err) {
      if (err instanceof AIError) throw err;
      if (isAbortError(err) || opts.signal?.aborted) {
        throw new AIError("Request aborted.", { code: "aborted", cause: err });
      }
      throw new AIError(networkMessage(err), { code: "network", cause: err });
    }

    return this.parseJsonResponse(raw, opts, allowEmpty);
  }

  private parseJsonResponse(raw: string, opts: ChatOptions, allowEmpty: boolean): string {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw new AIError("The AI provider returned an empty response.", { code: "empty" });
    }

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      throw new AIError("Could not parse the AI response as JSON.", { code: "parse", cause: err });
    }

    if (isProviderError(json)) {
      throw new AIError(providerErrorMessage(json) || "The AI provider reported an error.", {
        code: "http",
      });
    }

    const content = extractResponseContent(json);
    if (content === null) {
      throw new AIError("Unexpected response shape from the AI provider.", { code: "parse" });
    }
    if (content.trim().length === 0 && !allowEmpty) {
      throw new AIError("The AI provider returned an empty response.", { code: "empty" });
    }

    const reasoning = extractResponseReasoning(json);
    if (reasoning.length > 0) opts.onReasoningDelta?.(reasoning);

    const usage = extractUsage(json);
    if (usage) opts.onUsage?.(usage);

    if (content.length > 0) opts.onDelta?.(content);
    return content;
  }

  private async consumeStream(
    body: ReadableStream<Uint8Array>,
    opts: ChatOptions,
    allowEmpty: boolean,
  ): Promise<string> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let raw = "";
    let sawDone = false;

    const parser = createSSEParser((payload) => {
      const trimmed = payload.trim();
      if (trimmed.length === 0) return;
      if (trimmed === "[DONE]") {
        sawDone = true;
        return;
      }

      let json: unknown;
      try {
        json = JSON.parse(trimmed);
      } catch (err) {
        throw new AIError("Could not parse a streamed AI response chunk.", {
          code: "parse",
          cause: err,
        });
      }

      if (isProviderError(json)) {
        throw new AIError(providerErrorMessage(json) || "The AI provider reported an error.", {
          code: "http",
        });
      }

      const reasoning = extractStreamReasoning(json);
      if (reasoning.length > 0) opts.onReasoningDelta?.(reasoning);

      const delta = extractStreamDelta(json);
      if (delta.length > 0) {
        text += delta;
        opts.onDelta?.(delta);
      }

      const usage = extractUsage(json);
      if (usage) opts.onUsage?.(usage);
    });

    try {
      while (!sawDone) {
        const { done, value } = await reader.read();
        if (done) break;
        const decoded = decoder.decode(value, { stream: true });
        raw += decoded;
        parser.push(decoded);
      }

      if (!sawDone) {
        const tail = decoder.decode();
        if (tail.length > 0) {
          raw += tail;
          parser.push(tail);
        }
        parser.flush();
      }
    } finally {
      if (sawDone) {
        try {
          await reader.cancel();
        } catch {
          /* already closed */
        }
      } else {
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
      }
    }

    if (text.trim().length === 0 && !sawDone && raw.trim().length > 0) {
      const first = raw.trim()[0];
      // Some gateways return a plain JSON completion even when streaming was
      // requested and no SSE content-type was set.
      if (first === "{" || first === "[") {
        return this.parseJsonResponse(raw, opts, allowEmpty);
      }
    }

    if (text.trim().length === 0 && !allowEmpty) {
      throw new AIError("The AI provider returned an empty response.", { code: "empty" });
    }
    return text;
  }

  private ensureConfigured(config: AIRequestConfig): void {
    if (!isConfigured(config)) {
      throw new AIError(
        "AI is not configured. Set the API base URL, API key and model in settings.",
        { code: "not-configured" },
      );
    }
  }

  private normalizeError(err: unknown, signal?: AbortSignal): AIError {
    if (err instanceof AIError) return err;
    if (signal?.aborted || isAbortError(err)) {
      return new AIError("Request aborted.", { code: "aborted", cause: err });
    }
    return new AIError(networkMessage(err), { code: "network", cause: err });
  }
}

function isConfigured(config: AIRequestConfig): boolean {
  return Boolean(
    config &&
      typeof config.baseUrl === "string" &&
      config.baseUrl.trim().length > 0 &&
      typeof config.apiKey === "string" &&
      config.apiKey.trim().length > 0 &&
      typeof config.model === "string" &&
      config.model.trim().length > 0,
  );
}

function joinChatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(base)) return base;
  return `${base}/chat/completions`;
}

async function httpError(response: Response): Promise<AIError> {
  let raw = "";
  try {
    raw = await response.text();
  } catch {
    raw = "";
  }
  const detail = summarizeProviderError(raw);
  const suffix = detail ? `: ${detail}` : "";
  return new AIError(`AI request failed with HTTP ${response.status}${suffix}`, {
    status: response.status,
    code: "http",
  });
}

function summarizeProviderError(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  try {
    const json: unknown = JSON.parse(text);
    const message = providerErrorMessage(json);
    if (message) return message.slice(0, 500);
  } catch {
    /* plain text body */
  }
  return text.slice(0, 500);
}

function isProviderError(json: unknown): boolean {
  return (
    !!json &&
    typeof json === "object" &&
    !Array.isArray(json) &&
    (json as { error?: unknown }).error !== undefined &&
    (json as { error?: unknown }).error !== null
  );
}

function providerErrorMessage(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const error = (json as { error?: unknown; message?: unknown }).error;
  let message = "";

  if (typeof error === "string") {
    message = error;
  } else if (error && typeof error === "object") {
    const inner = (error as { message?: unknown }).message;
    if (typeof inner === "string") {
      message = inner;
    } else {
      try {
        message = JSON.stringify(error);
      } catch {
        message = "";
      }
    }
  } else if (typeof (json as { message?: unknown }).message === "string") {
    message = (json as { message: string }).message;
  }

  return message.trim().slice(0, 500);
}

function extractResponseContent(json: unknown): string | null {
  if (!json || typeof json !== "object") return null;
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;

  const choice = choices[0] as {
    message?: { content?: unknown };
    text?: unknown;
  };
  if (choice.message && choice.message.content !== undefined) {
    return toText(choice.message.content);
  }
  if (typeof choice.text === "string") return choice.text;
  return null;
}

function extractStreamDelta(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";

  const choice = choices[0] as {
    delta?: { content?: unknown } | string;
    message?: { content?: unknown };
    text?: unknown;
  };

  if (typeof choice.delta === "string") return choice.delta;
  const deltaContent = choice.delta?.content;
  if (deltaContent !== undefined) return toText(deltaContent);
  if (choice.message?.content !== undefined) return toText(choice.message.content);
  if (typeof choice.text === "string") return choice.text;
  return "";
}

/** DeepSeek streams reasoning in `delta.reasoning_content`; some providers use
 * `delta.reasoning` or expose it on a non-streamed `message`. */
function extractStreamReasoning(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";

  const choice = choices[0] as {
    delta?: unknown;
    message?: unknown;
  };

  const delta = choice.delta;
  if (delta && typeof delta === "object") {
    const value = readReasoningField(delta as Record<string, unknown>);
    if (value !== undefined) return typeof value === "string" ? value : "";
  }

  const message = choice.message;
  if (message && typeof message === "object") {
    const value = readReasoningField(message as Record<string, unknown>);
    if (value !== undefined) return typeof value === "string" ? value : "";
  }

  return "";
}

function extractResponseReasoning(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const choice = choices[0] as { message?: unknown };
  if (!choice.message || typeof choice.message !== "object") return "";

  const value = readReasoningField(choice.message as Record<string, unknown>);
  return typeof value === "string" ? value : "";
}

function readReasoningField(record: Record<string, unknown>): unknown {
  if (record.reasoning_content !== undefined) return record.reasoning_content;
  return record.reasoning;
}

function extractUsage(json: unknown): AIUsage | null {
  if (!json || typeof json !== "object") return null;
  const usage = (json as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return null;

  const record = usage as Record<string, unknown>;
  const details = record.prompt_tokens_details;
  const cached =
    record.prompt_cache_hit_tokens ??
    (details && typeof details === "object"
      ? (details as Record<string, unknown>).cached_tokens
      : undefined);

  const promptTokens = toCount(record.prompt_tokens);
  const completionTokens = toCount(record.completion_tokens);
  const cacheHitTokens = toCount(cached);
  const cacheMissTokens = toCount(record.prompt_cache_miss_tokens);

  if (
    promptTokens === 0 &&
    completionTokens === 0 &&
    cacheHitTokens === 0 &&
    cacheMissTokens === 0
  ) {
    return null;
  }

  return { promptTokens, completionTokens, cacheHitTokens, cacheMissTokens };
}

function toCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function supportsStreamUsage(baseUrl: string): boolean {
  const value = (baseUrl ?? "").trim().toLowerCase();
  if (value.includes("deepseek")) return true;
  try {
    const host = new URL(value).hostname;
    return host === "api.openai.com" || host.endsWith(".openai.com");
  } catch {
    return false;
  }
}

type ReasoningProvider = "deepseek" | "openai" | "openrouter" | "generic";

/** Identify the provider whose reasoning-effort field we know how to send. */
function reasoningProviderFor(baseUrl: string): ReasoningProvider {
  const value = (baseUrl ?? "").trim().toLowerCase();
  if (value.includes("deepseek")) return "deepseek";

  let host = "";
  try {
    host = new URL(value).hostname;
  } catch {
    return "generic";
  }

  if (host === "api.openai.com" || host.endsWith(".openai.com")) return "openai";
  if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) {
    return "openrouter";
  }
  return "generic";
}

/** OpenAI and OpenRouter only accept low/medium/high, so `max` degrades to `high`. */
function clampEffortForNestedField(
  effort: Exclude<ReasoningEffort, "default">,
): "low" | "medium" | "high" {
  return effort === "max" ? "high" : effort;
}

/**
 * Attach the configured reasoning effort using the field shape each provider
 * understands. Unknown OpenAI-compatible endpoints get nothing, because an
 * unexpected field is rejected with HTTP 400 on many gateways.
 */
function applyReasoningEffort(
  body: Record<string, unknown>,
  baseUrl: string,
  effort: ReasoningEffort | undefined,
): void {
  if (!effort || effort === "default") return;

  switch (reasoningProviderFor(baseUrl)) {
    case "deepseek":
      body.reasoning_effort = effort;
      return;
    case "openai":
      body.reasoning_effort = clampEffortForNestedField(effort);
      return;
    case "openrouter":
      body.reasoning = { effort: clampEffortForNestedField(effort) };
      return;
    default:
      return;
  }
}

function toText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";

  return value
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        const text = (part as { text?: unknown }).text;
        if (typeof text === "string") return text;
        const content = (part as { content?: unknown }).content;
        if (typeof content === "string") return content;
      }
      return "";
    })
    .join("");
}

function isAbortError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    (err as { name?: unknown }).name === "AbortError"
  );
}

function networkMessage(err: unknown): string {
  const detail = err instanceof Error && err.message ? err.message : "";
  return detail ? `Network request failed: ${detail}` : "Network request failed.";
}
