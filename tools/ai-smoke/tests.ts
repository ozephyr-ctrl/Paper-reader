import assert from "node:assert/strict";

import { AIClient, AIError } from "../../src/ai/client";
import {
  buildPaperChatMessages,
  buildTranslateMessages,
  selectFollowUpHistory,
} from "../../src/ai/prompts";
import { createSSEParser } from "../../src/ai/sse";
import { toggleMarkdownHighlight } from "../../src/reader/markdown-highlight";
import { parseMarkdownHeadings } from "../../src/reader/outline";
import { SessionStore } from "../../src/store";
import type { AIRequestConfig, AIUsage, ChatTurn, PaperSession } from "../../src/types";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`not ok - ${name}`);
    console.error(err);
  }
}

function tick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function baseConfig(overrides: Partial<AIRequestConfig> = {}): AIRequestConfig {
  return {
    baseUrl: "https://api.example.test/v1",
    apiKey: "sk-test",
    model: "test-model",
    temperature: 0.3,
    stream: true,
    reasoningEffort: "default",
    ...overrides,
  };
}

function sseResponse(chunks: string[], contentType = "text/event-stream"): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": contentType },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function asFetch(fn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
  return fn as typeof fetch;
}

// ---------------------------------------------------------------------------
// SSE parser
// ---------------------------------------------------------------------------

await test("SSE parser: payload split across chunks", () => {
  const events: string[] = [];
  const parser = createSSEParser((payload) => events.push(payload));
  parser.push("data: hel");
  parser.push("lo\n");
  parser.push("\ndata: world\n\n");
  assert.deepEqual(events, ["hello", "world"]);
});

await test("SSE parser: CRLF split between chunks", () => {
  const events: string[] = [];
  const parser = createSSEParser((payload) => events.push(payload));
  parser.push("data: one\r");
  parser.push("\n\r\ndata: two\r\n\r\n");
  assert.deepEqual(events, ["one", "two"]);
});

await test("SSE parser: multi-line data and comments", () => {
  const events: string[] = [];
  const parser = createSSEParser((payload) => events.push(payload));
  parser.push(": keep-alive\n\nevent: message\nid: 7\ndata: first\ndata: second: part\n\n");
  assert.deepEqual(events, ["first\nsecond: part"]);
});

await test("SSE parser: [DONE] passes through and flush emits tail", () => {
  const events: string[] = [];
  const parser = createSSEParser((payload) => events.push(payload));
  parser.push('data: {"choices":[]}\n\ndata: [DONE]\n\ndata: tail');
  assert.deepEqual(events, ['{"choices":[]}', "[DONE]"]);
  parser.flush();
  assert.deepEqual(events, ['{"choices":[]}', "[DONE]", "tail"]);
  parser.flush();
  assert.deepEqual(events, ['{"choices":[]}', "[DONE]", "tail"]);
});

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

await test("translate prompt: translation only, preserves formulas and citations", () => {
  const messages = buildTranslateMessages("We propose Eq. (1) and cite [12].", "中文");
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /only the translation/i);
  assert.match(messages[0].content, /formulas/i);
  assert.match(messages[0].content, /citation/i);
  assert.match(messages[0].content, /中文/);
  assert.deepEqual(messages[1], { role: "user", content: "We propose Eq. (1) and cite [12]." });
});

await test("paper chat: context budget keeps head+tail and omission marker", () => {
  const paperText =
    "[第 1 页]\n\nSTART-OF-PAPER " + "x".repeat(6000) + " END-OF-PAPER\n\n[第 3 页]";
  const messages = buildPaperChatMessages({
    title: "A Study",
    pageCount: 12,
    currentPage: 3,
    pageText: "Current page text",
    paperText,
    quote: "selected excerpt",
    scope: "paper",
    history: [],
    question: "What is the result?",
    maxContextChars: 1000,
  });

  const contextMessage = messages.find((m) => m.content.includes("<paper>"));
  assert.ok(contextMessage, "expected a context message");
  const inner = contextMessage.content.split("<paper>")[1].split("</paper>")[0].trim();

  assert.ok(inner.length <= 1000, `context length ${inner.length} exceeds budget`);
  assert.ok(inner.startsWith("[第 1 页]"), "head of context is preserved");
  assert.ok(inner.endsWith("[第 3 页]"), "tail of context is preserved");
  assert.ok(inner.includes("[…中间内容已省略…]"), "omission marker is present");
});

await test("paper chat: page markers, quote and scope", () => {
  const messages = buildPaperChatMessages({
    title: "Attention Is All You Need",
    pageCount: 11,
    currentPage: 4,
    pageText: "The encoder maps tokens to vectors.",
    paperText: "[第 1 页]\n\nAbstract\n\n[第 4 页]\n\nEncoder details",
    quote: "The encoder maps tokens to vectors.",
    quotePage: 4,
    scope: "page",
    history: [],
    question: "这一页说了什么？",
    maxContextChars: 8000,
  });

  assert.equal(messages[0].role, "system");
  const all = messages.map((m) => m.content).join("\n");
  assert.match(all, /Attention Is All You Need/);
  assert.match(all, /Total pages: 11/);
  assert.match(all, /Current page: 4/);
  assert.match(all, /cite/i);
  assert.ok(all.includes("[第 4 页]"), "page scope gets a page label");
  assert.ok(all.includes("<quote page=\"4\">"));
  assert.ok(all.includes("这一页说了什么？"));

  const contextMessage = messages.find((m) => m.content.includes("<paper>"));
  assert.ok(contextMessage);
  assert.ok(contextMessage.content.includes("The encoder maps tokens to vectors."));
  assert.ok(!contextMessage.content.includes("Encoder details"), "page scope must not include paper text");
});

await test("paper chat: markdown note omits page metadata and page citations", () => {
  const noteText = "# 研究笔记\n\n## 方法\n\nSparse attention lowers cost.";
  const messages = buildPaperChatMessages({
    title: "研究笔记",
    pageCount: 0,
    currentPage: 1,
    pageText: "",
    paperText: noteText,
    quote: "Sparse attention lowers cost.",
    scope: "paper",
    history: [],
    question: "核心论点是什么？",
    maxContextChars: 8000,
    documentKind: "markdown",
  });

  const system = messages[0].content;
  const all = messages.map((m) => m.content).join("\n");

  assert.match(system, /Markdown/);
  assert.ok(system.includes("Markdown note with no page numbers"));
  assert.ok(!/Total pages:/.test(all), "markdown prompts must not emit Total pages");
  assert.ok(!/Current page:/.test(all), "markdown prompts must not emit Current page");
  assert.ok(!/cite it inline/i.test(system), "markdown prompts must not ask for page citations");
  assert.ok(!/Page markers may be absent/i.test(system));
  assert.ok(all.includes(noteText), "note text is embedded in the context");
  assert.ok(all.includes("核心论点是什么？"));
  assert.ok(all.includes("<quote>"), "quote block present");
  assert.ok(!/<quote page=/.test(all), "markdown quote must not fabricate a page");
  assert.ok(!/\[第 \d+ 页\]/.test(all), "no page labels in markdown context");
});

await test("paper chat: PDF prompt keeps page metadata, markers and quote page", () => {
  const messages = buildPaperChatMessages({
    title: "A PDF Paper",
    pageCount: 5,
    currentPage: 2,
    pageText: "[第 2 页]\n\nMethod details.",
    paperText: "[第 1 页]\n\nIntro\n\n[第 2 页]\n\nMethod details.",
    quote: "Method details.",
    quotePage: 2,
    scope: "paper",
    history: [],
    question: "What is the method?",
    maxContextChars: 8000,
    documentKind: "pdf",
  });

  const system = messages[0].content;
  const all = messages.map((m) => m.content).join("\n");
  assert.match(all, /Total pages: 5/);
  assert.match(all, /Current page: 2/);
  assert.match(system, /cite it inline/i);
  assert.ok(system.includes("[第 3 页]"), "page marker example is kept for PDFs");
  assert.ok(
    messages[messages.length - 1].content.includes('<quote page="2">'),
    "PDF quote keeps its page attribute",
  );
});

await test("paper chat: missing documentKind defaults to the PDF prompt", () => {
  const messages = buildPaperChatMessages({
    title: "Legacy",
    pageCount: 3,
    currentPage: 1,
    pageText: "text",
    paperText: "text",
    scope: "paper",
    history: [],
    question: "q",
    maxContextChars: 1000,
  });
  const all = messages.map((m) => m.content).join("\n");
  assert.match(all, /Total pages: 3/);
  assert.match(all, /Current page: 1/);
});

await test("paper chat: stable prefix ignores currentPage; volatile metadata only in final turn", () => {
  const input = {
    title: "Stable",
    pageCount: 7,
    pageText: "page text",
    paperText: "[第 1 页]\n\nStable paper text",
    scope: "paper" as const,
    history: [
      { role: "user" as const, content: "Earlier question" },
      { role: "assistant" as const, content: "Earlier answer" },
    ],
    question: "New question",
    maxContextChars: 8000,
  };

  const first = buildPaperChatMessages({ ...input, currentPage: 2 });
  const second = buildPaperChatMessages({ ...input, currentPage: 9 });

  assert.equal(first.filter((m) => m.role === "system").length, 1);
  assert.equal(first.filter((m) => m.content.includes("<paper>")).length, 1);
  assert.equal(first.filter((m) => m.content.includes("<paper>"))[0].role, "user");
  assert.equal(first[0].content, second[0].content, "system prompt must stay stable");
  assert.equal(first[1].content, second[1].content, "document context must stay stable");
  assert.notEqual(
    first[first.length - 1].content,
    second[second.length - 1].content,
    "only the final question should change",
  );
  assert.ok(!first[0].content.includes("Current page:"));
  assert.ok(!first[1].content.includes("Current page:"));
  assert.match(first[first.length - 1].content, /Current page: 2/);
  assert.match(second[second.length - 1].content, /Current page: 9/);
  assert.match(first[first.length - 1].content, /Scope: whole paper/);
});

await test("paper chat: configurable history turns", () => {
  const history: { role: "user" | "assistant"; content: string }[] = [];
  for (let i = 0; i < 6; i += 1) {
    history.push({ role: "user", content: `q${i}` });
    history.push({ role: "assistant", content: `a${i}` });
  }

  const build = (historyTurns?: number) =>
    buildPaperChatMessages({
      title: "History",
      pageCount: 2,
      currentPage: 1,
      pageText: "page",
      paperText: "paper",
      scope: "paper",
      history,
      question: "next?",
      maxContextChars: 1000,
      historyTurns,
    });

  const two = build(2);
  const twoHistory = two
    .filter((m) => /^[qa]\d$/.test(m.content))
    .map((m) => m.content);
  assert.deepEqual(twoHistory, ["q4", "a4", "q5", "a5"]);

  const four = build(undefined);
  const fourHistory = four.filter((m) => /^[qa]\d$/.test(m.content));
  assert.equal(fourHistory.length, 12, "default is 8 turns (16 messages max)");

  const none = build(0);
  assert.equal(none.filter((m) => /^[qa]\d$/.test(m.content)).length, 0);
});

await test("paper chat: custom system prompt replaces instructions but keeps context", () => {
  const input = {
    title: "Custom",
    pageCount: 4,
    pageText: "page",
    paperText: "[第 1 页]\n\npaper body",
    scope: "paper" as const,
    history: [
      { role: "user" as const, content: "prior question" },
      { role: "assistant" as const, content: "prior answer" },
    ],
    question: "final question",
    maxContextChars: 4000,
  };

  const messages = buildPaperChatMessages({
    ...input,
    currentPage: 1,
    systemPrompt: "You are a terse assistant.",
    historyTurns: 4,
  });

  assert.deepEqual(messages[0], { role: "system", content: "You are a terse assistant." });
  assert.ok(!messages[0].content.includes("Page markers may be absent"));
  assert.ok(messages.some((m) => m.content.includes("<paper>")));
  assert.ok(messages.some((m) => m.content === "prior question"));
  assert.ok(messages.some((m) => m.content === "prior answer"));
  assert.match(messages[messages.length - 1].content, /final question/);

  const moved = buildPaperChatMessages({
    ...input,
    currentPage: 3,
    systemPrompt: "You are a terse assistant.",
    historyTurns: 4,
  });
  assert.equal(messages[0].content, moved[0].content);
  assert.equal(messages[1].content, moved[1].content);

  const blank = buildPaperChatMessages({
    ...input,
    currentPage: 1,
    systemPrompt: "   ",
  });
  assert.match(blank[0].content, /Answer the user's question using only the paper context/);
});

await test("paper chat: last 8 history turns, 4000 chars each, question not duplicated", () => {
  const history: { role: "user" | "assistant"; content: string }[] = [];
  for (let i = 0; i < 10; i += 1) {
    history.push({ role: "user", content: `turn-${i}` });
    history.push({
      role: "assistant",
      content: i === 9 ? "H".repeat(5000) : `answer-${i}`,
    });
  }
  history.push({ role: "user", content: "What is the result?" });

  const messages = buildPaperChatMessages({
    title: "Paper",
    pageCount: 5,
    currentPage: 1,
    pageText: "page",
    paperText: "paper",
    scope: "paper",
    history,
    question: "What is the result?",
    maxContextChars: 1000,
  });

  const historyMessages = messages.filter(
    (m) => m.content.startsWith("turn-") || m.content.startsWith("H") || m.content.startsWith("answer-"),
  );
  assert.equal(historyMessages.length, 16, "only the last 8 turns are kept");
  assert.ok(!historyMessages.some((m) => m.content === "turn-0"));
  assert.ok(!historyMessages.some((m) => m.content === "turn-1"));
  assert.ok(historyMessages.some((m) => m.content === "turn-2"));
  assert.ok(historyMessages.every((m) => m.content.length <= 4000));
  assert.equal(
    messages.slice(0, -1).filter((m) => m.content === "What is the result?").length,
    0,
    "the question is sent separately, not duplicated in history",
  );
  assert.equal(
    messages[messages.length - 1].content.match(/What is the result\?/g)?.length,
    1,
  );
});

await test("follow-up history: off sends no history", () => {
  const messages = [
    { role: "user" as const, content: "q0" },
    { role: "assistant" as const, content: "a0" },
    { role: "user" as const, content: "q1", followUp: false },
  ];
  assert.deepEqual(selectFollowUpHistory(messages, 2), []);
  assert.deepEqual(selectFollowUpHistory(messages, -1), []);
  assert.deepEqual(selectFollowUpHistory([], 0), []);
});

await test("follow-up history: chain starts at the anchor user turn", () => {
  const messages = [
    { role: "user" as const, content: "q0" },
    { role: "assistant" as const, content: "a0" },
    { role: "user" as const, content: "q1", followUp: true },
    { role: "assistant" as const, content: "a1" },
    { role: "user" as const, content: "q2", followUp: true },
    { role: "assistant" as const, content: "a2" },
    { role: "user" as const, content: "q3", followUp: true },
  ];
  const result = selectFollowUpHistory(messages, 6);
  assert.deepEqual(
    result.map((m) => m.content),
    ["q0", "a0", "q1", "a1", "q2", "a2"],
  );
  assert.deepEqual(
    result.map((m) => m.role),
    ["user", "assistant", "user", "assistant", "user", "assistant"],
  );
});

await test("follow-up history: no anchor carries all prior messages", () => {
  const messages = [
    { role: "user" as const, content: "q0", followUp: true },
    { role: "assistant" as const, content: "a0" },
    { role: "user" as const, content: "q1", followUp: true },
  ];
  const result = selectFollowUpHistory(messages, 2);
  assert.deepEqual(result.map((m) => m.content), ["q0", "a0"]);
});

await test("follow-up history: a later non-follow-up turn resets the anchor", () => {
  const messages = [
    { role: "user" as const, content: "q0" },
    { role: "assistant" as const, content: "a0" },
    { role: "user" as const, content: "q1", followUp: true },
    { role: "assistant" as const, content: "a1" },
    { role: "user" as const, content: "q2" },
    { role: "assistant" as const, content: "a2" },
    { role: "user" as const, content: "q3", followUp: true },
  ];

  assert.deepEqual(
    selectFollowUpHistory(messages, 4),
    [],
    "the reset turn itself must not carry history",
  );

  const result = selectFollowUpHistory(messages, 6);
  assert.deepEqual(result.map((m) => m.content), ["q2", "a2"]);
});

// ---------------------------------------------------------------------------
// AI client
// ---------------------------------------------------------------------------

await test("AI client: streams deltas and accumulates final text", async () => {
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;

  const client = new AIClient(() => baseConfig({ baseUrl: "https://api.example.test/v1/" }), {
    fetchImpl: asFetch(async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"cont',
        'ent":"lo"}}]}\n\ndata: [DONE]\n\n',
      ]);
    }),
  });

  const deltas: string[] = [];
  const text = await client.chat([{ role: "user", content: "hi" }], {
    onDelta: (delta) => deltas.push(delta),
  });

  assert.equal(text, "Hello");
  assert.deepEqual(deltas, ["Hel", "lo"]);
  assert.equal(capturedUrl, "https://api.example.test/v1/chat/completions");

  const headers = capturedInit?.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer sk-test");
  assert.equal(headers["Content-Type"], "application/json");

  const body = JSON.parse(String(capturedInit?.body));
  assert.equal(body.model, "test-model");
  assert.equal(body.stream, true);
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
});

await test("AI client: stream_options include_usage only for DeepSeek/OpenAI", async () => {
  let deepseekBody: Record<string, unknown> | undefined;
  const deepseek = new AIClient(
    () => baseConfig({ baseUrl: "https://api.deepseek.com/v1" }),
    {
      fetchImpl: asFetch(async (_input, init) => {
        deepseekBody = JSON.parse(String(init?.body));
        return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n']);
      }),
    },
  );
  await deepseek.chat([{ role: "user", content: "hi" }]);
  assert.deepEqual(deepseekBody?.stream_options, { include_usage: true });

  let exampleBody: Record<string, unknown> | undefined;
  const example = new AIClient(() => baseConfig(), {
    fetchImpl: asFetch(async (_input, init) => {
      exampleBody = JSON.parse(String(init?.body));
      return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n']);
    }),
  });
  await example.chat([{ role: "user", content: "hi" }]);
  assert.equal(exampleBody?.stream_options, undefined);

  let fallbackBody: Record<string, unknown> | undefined;
  const fallback = new AIClient(
    () => baseConfig({ baseUrl: "https://api.deepseek.com/v1" }),
    {
      fetchImpl: asFetch(async () => {
        throw new TypeError("Failed to fetch");
      }),
      requestUrlFallback: async (req) => {
        fallbackBody = JSON.parse(req.body);
        return JSON.stringify({ choices: [{ message: { content: "fallback" } }] });
      },
    },
  );
  await fallback.chat([{ role: "user", content: "hi" }]);
  assert.equal(fallbackBody?.stream, false);
  assert.equal(fallbackBody?.stream_options, undefined);
});

await test("AI client: reasoning effort is mapped per provider", async () => {
  const capture = async (
    config: Partial<AIRequestConfig>,
  ): Promise<Record<string, unknown>> => {
    let captured: Record<string, unknown> | undefined;
    const client = new AIClient(() => baseConfig(config), {
      fetchImpl: asFetch(async (_input, init) => {
        captured = JSON.parse(String(init?.body));
        return jsonResponse({ choices: [{ message: { content: "ok" } }] });
      }),
    });
    await client.chat([{ role: "user", content: "hi" }]);
    assert.ok(captured, "expected a request body");
    return captured;
  };

  const deepseek = await capture({
    baseUrl: "https://api.deepseek.com/v1",
    reasoningEffort: "max",
  });
  assert.equal(deepseek.reasoning_effort, "max");
  assert.equal(deepseek.reasoning, undefined);

  const deepseekHigh = await capture({
    baseUrl: "https://api.deepseek.com/v1",
    reasoningEffort: "high",
  });
  assert.equal(deepseekHigh.reasoning_effort, "high");

  const openai = await capture({
    baseUrl: "https://api.openai.com/v1",
    reasoningEffort: "max",
  });
  assert.equal(openai.reasoning_effort, "high", "max degrades to high on OpenAI");

  const openaiMedium = await capture({
    baseUrl: "https://api.openai.com/v1",
    reasoningEffort: "medium",
  });
  assert.equal(openaiMedium.reasoning_effort, "medium");

  const openrouter = await capture({
    baseUrl: "https://openrouter.ai/api/v1",
    reasoningEffort: "low",
  });
  assert.deepEqual(openrouter.reasoning, { effort: "low" });
  assert.equal(openrouter.reasoning_effort, undefined);

  const openrouterMax = await capture({
    baseUrl: "https://openrouter.ai/api/v1",
    reasoningEffort: "max",
  });
  assert.deepEqual(openrouterMax.reasoning, { effort: "high" });

  const def = await capture({
    baseUrl: "https://api.deepseek.com/v1",
    reasoningEffort: "default",
  });
  assert.equal(def.reasoning_effort, undefined);
  assert.equal(def.reasoning, undefined);

  const generic = await capture({
    baseUrl: "https://api.example.test/v1",
    reasoningEffort: "high",
  });
  assert.equal(generic.reasoning_effort, undefined);
  assert.equal(generic.reasoning, undefined);
});

await test("AI client: reasoning effort also rides the non-stream fallback body", async () => {
  let fallbackBody: Record<string, unknown> | undefined;
  const client = new AIClient(
    () => baseConfig({ baseUrl: "https://api.deepseek.com/v1", reasoningEffort: "low" }),
    {
      fetchImpl: asFetch(async () => {
        throw new TypeError("Failed to fetch");
      }),
      requestUrlFallback: async (req) => {
        fallbackBody = JSON.parse(req.body);
        return JSON.stringify({ choices: [{ message: { content: "fallback" } }] });
      },
    },
  );

  await client.chat([{ role: "user", content: "hi" }]);
  assert.equal(fallbackBody?.reasoning_effort, "low");
  assert.equal(fallbackBody?.stream, false);
  assert.equal(fallbackBody?.stream_options, undefined);
});

await test("AI client: streams reasoning separately from content and reports usage", async () => {
  const client = new AIClient(
    () => baseConfig({ baseUrl: "https://api.deepseek.com/v1" }),
    {
      fetchImpl: asFetch(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"Think "}}]}\n\n',
          'data: {"choices":[{"delta":{"reasoning":"more"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"Ans"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"wer"}}],"usage":{"prompt_tokens":100,"completion_tokens":12,"prompt_cache_hit_tokens":64,"prompt_cache_miss_tokens":36}}\n\n',
          "data: [DONE]\n\n",
        ]),
      ),
    },
  );

  const reasoning: string[] = [];
  const deltas: string[] = [];
  const usages: AIUsage[] = [];
  const text = await client.chat([{ role: "user", content: "hi" }], {
    onDelta: (delta) => deltas.push(delta),
    onReasoningDelta: (delta) => reasoning.push(delta),
    onUsage: (usage) => usages.push(usage),
  });

  assert.equal(text, "Answer");
  assert.deepEqual(deltas, ["Ans", "wer"], "reasoning must not mix into answer content");
  assert.deepEqual(reasoning, ["Think ", "more"]);
  assert.deepEqual(usages, [
    {
      promptTokens: 100,
      completionTokens: 12,
      cacheHitTokens: 64,
      cacheMissTokens: 36,
    },
  ]);
});

await test("AI client: usage is parsed from any chunk and later usage overwrites", async () => {
  const client = new AIClient(
    () => baseConfig({ baseUrl: "https://api.deepseek.com/v1" }),
    {
      fetchImpl: asFetch(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"content":"A"}}],"usage":{"prompt_tokens":10,"completion_tokens":1,"prompt_cache_hit_tokens":4,"prompt_cache_miss_tokens":6}}\n\n',
          'data: {"choices":[{"delta":{"content":"B"}}],"usage":{"prompt_tokens":20,"completion_tokens":2,"prompt_cache_hit_tokens":15,"prompt_cache_miss_tokens":5}}\n\n',
          "data: [DONE]\n\n",
        ]),
      ),
    },
  );

  const usages: AIUsage[] = [];
  const text = await client.chat([{ role: "user", content: "hi" }], {
    onUsage: (usage) => usages.push(usage),
  });

  assert.equal(text, "AB");
  assert.equal(usages.length, 2);
  const latest = usages[usages.length - 1];
  assert.equal(latest.promptTokens, 20);
  assert.equal(latest.cacheHitTokens, 15);
  assert.equal(latest.cacheMissTokens, 5);
});

await test("AI client: non-stream reasoning and usage fallbacks", async () => {
  const client = new AIClient(() => baseConfig({ stream: false }), {
    fetchImpl: asFetch(async () =>
      jsonResponse({
        choices: [{ message: { content: "answer", reasoning: "why" } }],
        usage: {
          prompt_tokens: 20,
          completion_tokens: 4,
          prompt_cache_hit_tokens: 8,
          prompt_cache_miss_tokens: 12,
        },
      }),
    ),
  });

  const reasoning: string[] = [];
  const deltas: string[] = [];
  const usages: AIUsage[] = [];
  const text = await client.chat([{ role: "user", content: "hi" }], {
    onDelta: (delta) => deltas.push(delta),
    onReasoningDelta: (delta) => reasoning.push(delta),
    onUsage: (usage) => usages.push(usage),
  });

  assert.equal(text, "answer");
  assert.deepEqual(reasoning, ["why"]);
  assert.deepEqual(deltas, ["answer"]);
  assert.equal(usages.length, 1);
  assert.equal(usages[0].cacheHitTokens, 8);
  assert.equal(usages[0].promptTokens, 20);
});

await test("AI client: keeps an explicit /chat/completions URL", async () => {
  let capturedUrl = "";
  const client = new AIClient(() => baseConfig({ baseUrl: "https://api.example.test/v1/chat/completions" }), {
    fetchImpl: asFetch(async (input) => {
      capturedUrl = String(input);
      return jsonResponse({ choices: [{ message: { content: "ok" } }] });
    }),
  });

  await client.chat([{ role: "user", content: "hi" }]);
  assert.equal(capturedUrl, "https://api.example.test/v1/chat/completions");
});

await test("AI client: JSON response despite stream=true is parsed and emitted once", async () => {
  const client = new AIClient(() => baseConfig({ stream: true }), {
    fetchImpl: asFetch(async () =>
      jsonResponse({ choices: [{ message: { content: "JSON reply" } }] }),
    ),
  });

  const deltas: string[] = [];
  const text = await client.chat([{ role: "user", content: "hi" }], {
    onDelta: (delta) => deltas.push(delta),
  });

  assert.equal(text, "JSON reply");
  assert.deepEqual(deltas, ["JSON reply"]);
});

await test("AI client: JSON body without JSON content-type is still parsed", async () => {
  const client = new AIClient(() => baseConfig({ stream: true }), {
    fetchImpl: asFetch(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "typed as text" } }] })),
    ),
  });

  const deltas: string[] = [];
  const text = await client.chat([{ role: "user", content: "hi" }], {
    onDelta: (delta) => deltas.push(delta),
  });

  assert.equal(text, "typed as text");
  assert.deepEqual(deltas, ["typed as text"]);
});

await test("AI client: non-streaming request", async () => {
  let streamFlag: unknown;
  const client = new AIClient(() => baseConfig({ stream: false }), {
    fetchImpl: asFetch(async (_input, init) => {
      streamFlag = JSON.parse(String(init?.body)).stream;
      return jsonResponse({ choices: [{ message: { content: "quiet reply" } }] });
    }),
  });

  const text = await client.chat([{ role: "user", content: "hi" }]);
  assert.equal(text, "quiet reply");
  assert.equal(streamFlag, false);
});

await test("AI client: HTTP errors carry status and provider message", async () => {
  const client = new AIClient(() => baseConfig(), {
    fetchImpl: asFetch(async () =>
      new Response('{"error":{"message":"Invalid API key"}}', {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    ),
  });

  await assert.rejects(
    client.chat([{ role: "user", content: "hi" }]),
    (err: unknown) => {
      assert.ok(err instanceof AIError);
      assert.equal(err.code, "http");
      assert.equal(err.status, 401);
      assert.match(err.message, /Invalid API key/);
      return true;
    },
  );
});

await test("AI client: aborted signal maps to AIError code aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;

  const client = new AIClient(() => baseConfig(), {
    fetchImpl: asFetch(async () => {
      called = true;
      return jsonResponse({ choices: [{ message: { content: "nope" } }] });
    }),
  });

  await assert.rejects(
    client.chat([{ role: "user", content: "hi" }], { signal: controller.signal }),
    (err: unknown) => err instanceof AIError && err.code === "aborted",
  );
  assert.equal(called, false, "aborted request must not start fetching");
});

await test("AI client: fetch AbortError maps to AIError code aborted", async () => {
  const client = new AIClient(() => baseConfig(), {
    fetchImpl: asFetch(async () => {
      const error = new Error("aborted by host");
      error.name = "AbortError";
      throw error;
    }),
  });

  await assert.rejects(
    client.chat([{ role: "user", content: "hi" }]),
    (err: unknown) => err instanceof AIError && err.code === "aborted",
  );
});

await test("AI client: network TypeError falls back to requestUrl once, non-streaming", async () => {
  let fallbackRequest:
    | { url: string; headers: Record<string, string>; body: string }
    | undefined;

  const client = new AIClient(() => baseConfig({ stream: true }), {
    fetchImpl: asFetch(async () => {
      throw new TypeError("Failed to fetch");
    }),
    requestUrlFallback: async (req) => {
      fallbackRequest = req;
      return JSON.stringify({ choices: [{ message: { content: "fallback ok" } }] });
    },
  });

  const deltas: string[] = [];
  const text = await client.translate("hello", "中文", {
    onDelta: (delta) => deltas.push(delta),
  });

  assert.equal(text, "fallback ok");
  assert.deepEqual(deltas, ["fallback ok"]);
  assert.ok(fallbackRequest, "fallback must be called");
  assert.equal(fallbackRequest.url, "https://api.example.test/v1/chat/completions");
  assert.equal(fallbackRequest.headers.Authorization, "Bearer sk-test");
  assert.equal(JSON.parse(fallbackRequest.body).stream, false);
});

await test("AI client: network error without fallback", async () => {
  const client = new AIClient(() => baseConfig(), {
    fetchImpl: asFetch(async () => {
      throw new TypeError("Failed to fetch");
    }),
  });

  await assert.rejects(
    client.chat([{ role: "user", content: "hi" }]),
    (err: unknown) => err instanceof AIError && err.code === "network",
  );
});

await test("AI client: not configured", async () => {
  const client = new AIClient(() => baseConfig({ apiKey: "" }));
  assert.equal(client.isConfigured(), false);
  await assert.rejects(
    client.testConnection(),
    (err: unknown) => err instanceof AIError && err.code === "not-configured",
  );
});

await test("AI client: testConnection uses max_tokens 1 and non-streaming", async () => {
  let capturedBody: Record<string, unknown> | undefined;
  const client = new AIClient(() => baseConfig({ stream: true }), {
    fetchImpl: asFetch(async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body));
      return jsonResponse({ choices: [{ message: { content: "pong" } }] });
    }),
  });

  const model = await client.testConnection();
  assert.equal(model, "test-model");
  assert.equal(capturedBody?.max_tokens, 1);
  assert.equal(capturedBody?.stream, false);
  assert.deepEqual(capturedBody?.messages, [{ role: "user", content: "ping" }]);
});

// ---------------------------------------------------------------------------
// Session store
// ---------------------------------------------------------------------------

function sessionData(): { sessions: Record<string, PaperSession> } {
  return { sessions: {} };
}

await test("store: get creates a default session", () => {
  let saves = 0;
  const store = new SessionStore(sessionData(), () => {
    saves += 1;
  });

  const session = store.get("papers/a.pdf");
  assert.equal(session.filePath, "papers/a.pdf");
  assert.equal(session.lastPage, 1);
  assert.equal(session.scrollTop, 0);
  assert.deepEqual(session.messages, []);

  store.flush();
  assert.equal(saves, 1);
  store.flush();
  assert.equal(saves, 1);
});

await test("store: patch updates fields and timestamp", () => {
  let clock = 100;
  const store = new SessionStore(sessionData(), () => {}, () => clock);
  const session = store.get("a.pdf");

  clock = 200;
  store.patch("a.pdf", { title: "Paper A", lastPage: 7, scrollTop: 1234 });

  assert.equal(session.title, "Paper A");
  assert.equal(session.lastPage, 7);
  assert.equal(session.scrollTop, 1234);
  assert.equal(session.updatedAt, 200);
  store.flush();
});

await test("store: setMessages caps count and content length", () => {
  const store = new SessionStore(sessionData(), () => {});
  const turns: ChatTurn[] = Array.from({ length: 45 }, (_, i) => ({
    id: `m${i}`,
    role: "user",
    content: i === 44 ? "z".repeat(25000) : `message ${i}`,
    createdAt: i,
  }));

  const session = store.get("a.pdf");
  store.setMessages("a.pdf", turns);

  assert.equal(session.messages.length, 40);
  assert.equal(session.messages[0].id, "m5");
  assert.equal(session.messages[39].id, "m44");
  assert.equal(session.messages[39].content.length, 20000);
  store.flush();
});

await test("store: preserves reasoning and caps it at 20000 chars", () => {
  const store = new SessionStore(sessionData(), () => {});
  const turns: ChatTurn[] = [
    {
      id: "a",
      role: "assistant",
      content: "answer",
      reasoning: "r".repeat(25000),
      cacheHitTokens: 64,
      promptTokens: 100,
      createdAt: 1,
    },
    {
      id: "b",
      role: "assistant",
      content: "short",
      reasoning: "keep",
      cacheHitTokens: 5,
      promptTokens: 10,
      createdAt: 2,
    },
  ];

  store.setMessages("a.pdf", turns);
  const session = store.get("a.pdf");

  assert.equal(session.messages[0].reasoning?.length, 20000);
  assert.equal(session.messages[0].cacheHitTokens, 64);
  assert.equal(session.messages[0].promptTokens, 100);
  assert.equal(session.messages[0].content, "answer");
  assert.equal(session.messages[1].reasoning, "keep");
  assert.equal(session.messages[1].cacheHitTokens, 5);
  store.flush();
});

await test("store: patch with messages applies the same caps", () => {
  const store = new SessionStore(sessionData(), () => {});
  const session = store.get("a.pdf");
  const turns: ChatTurn[] = Array.from({ length: 41 }, (_, i) => ({
    id: `p${i}`,
    role: "assistant",
    content: "x".repeat(i === 40 ? 21000 : 10),
    createdAt: i,
  }));

  store.patch("a.pdf", { messages: turns });
  assert.equal(session.messages.length, 40);
  assert.equal(session.messages[39].id, "p40");
  assert.equal(session.messages[39].content.length, 20000);
  store.flush();
});

await test("store: recent sorts by updatedAt and honours limit", () => {
  let clock = 1;
  const store = new SessionStore(sessionData(), () => {}, () => clock);
  store.get("a.pdf");
  clock = 2;
  store.get("b.pdf");
  clock = 3;
  store.get("c.pdf");

  assert.deepEqual(
    store.recent(2).map((s) => s.filePath),
    ["c.pdf", "b.pdf"],
  );
  assert.equal(store.recent(10).length, 3);
  assert.deepEqual(store.recent(0), []);
  store.flush();
});

await test("store: debounced save and flush", async () => {
  let saves = 0;
  const store = new SessionStore(sessionData(), () => {
    saves += 1;
  });
  store.get("a.pdf");
  store.flush();
  saves = 0;

  store.patch("a.pdf", { lastPage: 2 });
  assert.equal(saves, 0, "patch must not save synchronously");
  await tick(300);
  store.patch("a.pdf", { lastPage: 3 });
  await tick(300);
  assert.equal(saves, 0, "timer should restart on each change");
  await tick(400);
  assert.equal(saves, 1, "one save after the debounce window");

  store.setMessages("a.pdf", []);
  assert.equal(saves, 1);
  store.flush();
  assert.equal(saves, 2, "flush persists immediately");

  await tick(700);
  assert.equal(saves, 2, "flush cancels the pending timer");
});

await test("store: caps at 60 sessions, dropping the oldest", () => {
  let clock = 0;
  const store = new SessionStore(sessionData(), () => {}, () => {
    clock += 1;
    return clock;
  });

  for (let i = 0; i < 61; i += 1) store.get(`p${i}.pdf`);

  const json = store.toJSON();
  assert.equal(Object.keys(json).length, 60);
  assert.equal(json["p0.pdf"], undefined);
  assert.ok(json["p60.pdf"]);
  assert.equal(store.recent(1)[0].filePath, "p60.pdf");
  store.flush();
});

// ---------------------------------------------------------------------------
// Markdown highlight helper
// ---------------------------------------------------------------------------

await test("markdown highlight: wraps a single selection in ==", () => {
  const result = toggleMarkdownHighlight("Hello world", "world");
  assert.equal(result.status, "added");
  assert.equal(result.data, "Hello ==world==");
});

await test("markdown highlight: removes surrounding ==", () => {
  const result = toggleMarkdownHighlight("Hello ==world== again", "world");
  assert.equal(result.status, "removed");
  assert.equal(result.data, "Hello world again");
});

await test("markdown highlight: matches across source newlines and spaces", () => {
  const data = "First   line\ncontinues\there\nlast";
  const result = toggleMarkdownHighlight(data, "First line continues here");
  assert.equal(result.status, "added");
  assert.equal(result.data, "==First   line\ncontinues\there==\nlast");
});

await test("markdown highlight: ambiguous selection is never modified", () => {
  const data = "foo bar foo";
  const result = toggleMarkdownHighlight(data, "foo");
  assert.equal(result.status, "ambiguous");
  assert.equal(result.data, data);
});

await test("markdown highlight: missing or empty selection is not-found", () => {
  const data = "alpha beta";
  const empty = toggleMarkdownHighlight(data, "   ");
  assert.equal(empty.status, "not-found");
  assert.equal(empty.data, data);

  const missing = toggleMarkdownHighlight(data, "gamma");
  assert.equal(missing.status, "not-found");
  assert.equal(missing.data, data);
});

await test("markdown highlight: frontmatter and other bytes are preserved", () => {
  const data = [
    "---",
    "title: Note",
    "tags: [a, b]",
    "---",
    "",
    "# Heading",
    "",
    "Keep this **bold** sentence.",
    "",
    "Target paragraph here.",
    "",
    "Trailing text & symbols <ok>.",
    "",
  ].join("\n");
  const result = toggleMarkdownHighlight(data, "Target paragraph here.");
  assert.equal(result.status, "added");
  assert.equal(
    result.data,
    data.replace(
      "Target paragraph here.",
      "==Target paragraph here.==",
    ),
  );

  const removed = toggleMarkdownHighlight(result.data, "Target paragraph here.");
  assert.equal(removed.status, "removed");
  assert.equal(removed.data, data);
});

await test("markdown highlight: inline code in the selection keeps its backticks", () => {
  const data = "采用`area_fit_t6`，默认";
  const result = toggleMarkdownHighlight(data, "area_fit_t6");
  assert.equal(result.status, "added");
  assert.equal(result.data, "采用==`area_fit_t6`==，默认");
});

await test("markdown highlight: selection spanning inline code wraps the whole paragraph", () => {
  const data = "采用`area_fit_t6`，默认";
  const result = toggleMarkdownHighlight(data, "采用area_fit_t6，默认");
  assert.equal(result.status, "added");
  assert.equal(result.data, "==采用`area_fit_t6`，默认==");
});

await test("markdown highlight: bold in the selection keeps its markers", () => {
  const data = "默认**信念合同**：";
  const result = toggleMarkdownHighlight(data, "信念合同");
  assert.equal(result.status, "added");
  assert.equal(result.data, "默认==**信念合同**==：");
});

await test("markdown highlight: paragraph selection spanning bold wraps the whole paragraph", () => {
  const data = "默认**信念合同**：";
  const result = toggleMarkdownHighlight(data, "默认信念合同：");
  assert.equal(result.status, "added");
  assert.equal(result.data, "==默认**信念合同**：==");
});

await test("markdown highlight: underscores in identifiers are not treated as italics", () => {
  const data = "trust_t6 控制与 ref_curve=T1d 保持";
  const result = toggleMarkdownHighlight(data, "trust_t6 控制与 ref_curve=T1d 保持");
  assert.equal(result.status, "added");
  assert.equal(result.data, `==${data}==`);
});

await test("markdown highlight: HTML entities match their rendered character", () => {
  const data = "a &times; b";

  const token = toggleMarkdownHighlight(data, "×");
  assert.equal(token.status, "added");
  assert.equal(token.data, "a ==&times;== b");

  const whole = toggleMarkdownHighlight(data, "a × b");
  assert.equal(whole.status, "added");
  assert.equal(whole.data, "==a &times; b==");
});

await test("markdown highlight: astral entity does not shift later offsets", () => {
  const data = "a &#x1F600; b";

  const after = toggleMarkdownHighlight(data, "b");
  assert.equal(after.status, "added");
  assert.equal(after.data, "a &#x1F600; ==b==");

  const whole = toggleMarkdownHighlight(data, "a 😀 b");
  assert.equal(whole.status, "added");
  assert.equal(whole.data, "==a &#x1F600; b==");
});

await test("markdown highlight: soft line break matches a single space", () => {
  const data = "soft break\nstill here";
  const result = toggleMarkdownHighlight(data, "soft break still here");
  assert.equal(result.status, "added");
  assert.equal(result.data, "==soft break\nstill here==");
});

await test("markdown highlight: re-highlighting the same selection restores the source", () => {
  const data = "采用`area_fit_t6`，默认 **信念合同**：a &times; b";
  const selection = "采用area_fit_t6，默认 信念合同：a × b";

  const added = toggleMarkdownHighlight(data, selection);
  assert.equal(added.status, "added");
  assert.equal(added.data, `==${data}==`);

  const removed = toggleMarkdownHighlight(added.data, selection);
  assert.equal(removed.status, "removed");
  assert.equal(removed.data, data);
});

await test("markdown highlight: duplicate paragraph is ambiguous and untouched", () => {
  const data = "重复段落\n\n重复段落";
  const result = toggleMarkdownHighlight(data, "重复段落");
  assert.equal(result.status, "ambiguous");
  assert.equal(result.data, data);
});

await test("markdown highlight: absent selection is not-found and untouched", () => {
  const data = "只有这些文字。";
  const result = toggleMarkdownHighlight(data, "不存在的段落");
  assert.equal(result.status, "not-found");
  assert.equal(result.data, data);
});

await test("markdown highlight: long paragraph keeps surrounding bytes intact", () => {
  const paragraph =
    "我们在正文里使用 `area_fit_t6` 与 **信念合同**，其中 a &times; b 表示乘积。";
  const data = ["# 方法", "", "前一段。", "", paragraph, "", "后一段。"].join("\n");
  const selection =
    "我们在正文里使用 area_fit_t6 与 信念合同，其中 a × b 表示乘积。";

  const result = toggleMarkdownHighlight(data, selection);
  assert.equal(result.status, "added");
  assert.equal(result.data, data.replace(paragraph, `==${paragraph}==`));
  assert.ok(result.data.startsWith("# 方法\n\n前一段。\n\n"));
  assert.ok(result.data.endsWith("\n\n后一段。"));
});

await test("outline: ATX levels 1-6, trailing hashes and 1-based lines", () => {
  const md = [
    "# One",
    "",
    "## Two ##",
    "### Three ###",
    "#### Four",
    "##### Five",
    "###### Six ######",
    "####### Seven",
  ].join("\n");

  const headings = parseMarkdownHeadings(md);
  assert.deepEqual(
    headings.map((h) => h.level),
    [1, 2, 3, 4, 5, 6],
  );
  assert.deepEqual(
    headings.map((h) => h.text),
    ["One", "Two", "Three", "Four", "Five", "Six"],
  );
  assert.deepEqual(
    headings.map((h) => h.line),
    [1, 3, 4, 5, 6, 7],
  );
});

await test("outline: three-space indent is a heading, four is indented code", () => {
  const md = ["   ### Indented", "    # Code", "\t# Tab code", "# Tight"].join(
    "\n",
  );

  const headings = parseMarkdownHeadings(md);
  assert.deepEqual(
    headings.map((h) => h.text),
    ["Indented", "Tight"],
  );
  assert.deepEqual(
    headings.map((h) => h.line),
    [1, 4],
  );
});

await test("outline: ignores fenced code blocks (``` and ~~~)", () => {
  const md = [
    "# Top",
    "```js",
    "# hidden by backticks",
    "```",
    "## After backticks",
    "~~~",
    "# hidden by tildes",
    "~~~",
    "### Tail",
  ].join("\n");

  const headings = parseMarkdownHeadings(md);
  assert.deepEqual(
    headings.map((h) => h.text),
    ["Top", "After backticks", "Tail"],
  );
  assert.deepEqual(
    headings.map((h) => h.line),
    [1, 5, 9],
  );
});

await test("outline: a different fence character does not close the block", () => {
  const md = ["```", "# hidden", "~~~", "# still hidden", "```", "## Visible"].join(
    "\n",
  );

  const headings = parseMarkdownHeadings(md);
  assert.deepEqual(
    headings.map((h) => h.text),
    ["Visible"],
  );
  assert.equal(headings[0].line, 6);
});

await test("outline: strips inline formatting from the label", () => {
  const md = [
    "## **Bold** and `code`",
    "### [[Page|alias]] plus [text](https://example.test) and ==hl==",
    "#### ![alt](img.png) image and <span>tag</span> words",
    "##### *italic* _em_ ~~gone~~",
  ].join("\n");

  const headings = parseMarkdownHeadings(md);
  assert.deepEqual(
    headings.map((h) => h.text),
    [
      "Bold and code",
      "alias plus text and hl",
      "alt image and tag words",
      "italic em gone",
    ],
  );
});

await test("outline: empty heading lines are skipped", () => {
  const md = ["#", "##", "### ###", "####   ", "# Real"].join("\n");

  const headings = parseMarkdownHeadings(md);
  assert.equal(headings.length, 1);
  assert.equal(headings[0].text, "Real");
  assert.equal(headings[0].line, 5);
});

await test("outline: no headings yields an empty array", () => {
  assert.deepEqual(parseMarkdownHeadings(""), []);
  assert.deepEqual(parseMarkdownHeadings("plain text\n\nno hashes here"), []);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
