import { describe, it, expect, vi } from "vitest";
import {
  AIClient,
  AnthropicProvider,
  CachedStorage,
  ContextManager,
  GeminiProvider,
  MemoryStorage,
  OpenAICompatibleProvider,
  ResponseCache,
  Session,
  createOTelHooks,
  type IProvider,
  type IStorage,
  type ProviderChatRequest,
} from "../../src/index.js";
import {
  MemoryManager as CoreMemoryManager,
  InMemoryMemoryStorage,
  computeMemoryContentHash,
  parseScopedTag,
} from "../../src/core.js";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeSseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const ev of events) {
          controller.enqueue(encoder.encode(ev));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

describe("Comprehensive SDK Upgrade", () => {
  it("preserves cachedTokens, cacheCreationTokens, and reasoningTokens across all providers", async () => {
    // OpenAI chat + stream
    const openaiChat = new OpenAICompatibleProvider({
      protocol: "openai",
      baseUrl: "https://mock.openai.local/v1",
      model: "o3-mini",
      fetch: async () =>
        makeJsonResponse({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 45,
            total_tokens: 165,
            prompt_tokens_details: { cached_tokens: 80 },
            completion_tokens_details: { reasoning_tokens: 30 },
          },
        }),
    });
    const oRes = await openaiChat.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(oRes.usage).toEqual({
      promptTokens: 120,
      completionTokens: 45,
      totalTokens: 165,
      cachedTokens: 80,
      reasoningTokens: 30,
    });

    const openaiStream = new OpenAICompatibleProvider({
      protocol: "openai",
      baseUrl: "https://mock.openai.local/v1",
      model: "o3-mini",
      fetch: async () =>
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120,"prompt_tokens_details":{"cached_tokens":60},"completion_tokens_details":{"reasoning_tokens":10}}}\n\n',
          "data: [DONE]\n\n",
        ]),
    });
    let oStreamUsage;
    for await (const ch of await openaiStream.chatStream({
      messages: [{ role: "user", content: "hi" }],
    })) {
      if (ch.done) oStreamUsage = ch.usage;
    }
    expect(oStreamUsage?.cachedTokens).toBe(60);
    expect(oStreamUsage?.reasoningTokens).toBe(10);

    // Anthropic chat + stream + cache_control
    let capturedAnthropicBody: any;
    const anthropic = new AnthropicProvider({
      protocol: "anthropic",
      baseUrl: "https://mock.anthropic.local",
      apiKey: "test-key",
      model: "claude-sonnet-4",
      fetch: async (_url, init) => {
        capturedAnthropicBody = JSON.parse(String(init?.body));
        return makeJsonResponse({
          content: [{ type: "text", text: "hello" }],
          stop_reason: "end_turn",
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 50,
            output_tokens: 25,
          },
        });
      },
    });
    const aRes = await anthropic.chat({
      system: "Stable large system prompt",
      cacheControl: true,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(capturedAnthropicBody.system).toEqual([
      {
        type: "text",
        text: "Stable large system prompt",
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(aRes.usage).toEqual({
      promptTokens: 560,
      completionTokens: 25,
      totalTokens: 585,
      cachedTokens: 500,
      cacheCreationTokens: 50,
    });

    const anthropicStream = new AnthropicProvider({
      protocol: "anthropic",
      baseUrl: "https://mock.anthropic.local",
      apiKey: "test-key",
      model: "claude-sonnet-4",
      fetch: async () =>
        makeSseResponse([
          'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"cache_read_input_tokens":200,"cache_creation_input_tokens":40}}}\n\n',
          'data: {"type":"content_block_delta","delta":{"text":"ok"}}\n\n',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
          'data: {"type":"message_stop"}\n\n',
        ]),
    });
    let aStreamUsage;
    for await (const ch of await anthropicStream.chatStream({
      messages: [{ role: "user", content: "hi" }],
    })) {
      if (ch.done) aStreamUsage = ch.usage;
    }
    expect(aStreamUsage).toEqual({
      promptTokens: 245,
      completionTokens: 12,
      totalTokens: 257,
      cachedTokens: 200,
      cacheCreationTokens: 40,
    });

    // Gemini chat
    const gemini = new GeminiProvider({
      protocol: "gemini",
      baseUrl: "https://mock.gemini.local",
      apiKey: "test-key",
      model: "gemini-2.5-pro",
      fetch: async () =>
        makeJsonResponse({
          candidates: [
            { content: { parts: [{ text: "answer" }] }, finishReason: "STOP" },
          ],
          usageMetadata: {
            promptTokenCount: 200,
            cachedContentTokenCount: 150,
            candidatesTokenCount: 30,
            thoughtsTokenCount: 40,
            totalTokenCount: 270,
          },
        }),
    });
    const gRes = await gemini.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(gRes.usage).toEqual({
      promptTokens: 200,
      completionTokens: 70,
      totalTokens: 270,
      cachedTokens: 150,
      reasoningTokens: 40,
    });
  });

  it("forwards native responseFormat from chatJson for custom OpenAI-compatible and Gemini providers", async () => {
    let capturedOpenaiBody: any;
    const customOpenai = new OpenAICompatibleProvider({
      protocol: "deepseek",
      baseUrl: "https://mock.deepseek.local/v1",
      model: "deepseek-chat",
      fetch: async (_url, init) => {
        capturedOpenaiBody = JSON.parse(String(init?.body));
        return makeJsonResponse({
          choices: [
            { message: { role: "assistant", content: '{"name":"Alice"}' }, finish_reason: "stop" },
          ],
        });
      },
    });
    const s1 = new Session({
      userId: "u1",
      sessionId: "json_openai",
      storage: new MemoryStorage(),
      provider: customOpenai,
    });
    const r1 = await s1.chatJson<{ name: string }>("extract", {
      schemaName: "user_info",
      strict: true,
      schema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: false,
      },
    });
    expect(r1.data).toEqual({ name: "Alice" });
    expect(capturedOpenaiBody.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        name: "user_info",
        strict: true,
        schema: {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
          additionalProperties: false,
        },
      },
    });

    let capturedGeminiBody: any;
    const gemini = new GeminiProvider({
      protocol: "gemini",
      baseUrl: "https://mock.gemini.local",
      apiKey: "k",
      model: "gemini-2.5-flash",
      fetch: async (_url, init) => {
        capturedGeminiBody = JSON.parse(String(init?.body));
        return makeJsonResponse({
          candidates: [
            { content: { parts: [{ text: '{"score":99}' }] }, finishReason: "STOP" },
          ],
        });
      },
    });
    const s2 = new Session({
      userId: "u1",
      sessionId: "json_gemini",
      storage: new MemoryStorage(),
      provider: gemini,
    });
    const r2 = await s2.chatJson<{ score: number }>("extract", {
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { score: { type: "number" } },
        additionalProperties: false,
      },
    });
    expect(r2.data).toEqual({ score: 99 });
    expect(capturedGeminiBody.generationConfig.responseMimeType).toBe("application/json");
    expect(capturedGeminiBody.generationConfig.responseSchema).toEqual({
      type: "object",
      properties: { score: { type: "number" } },
    });
  });

  it("includes cacheControl and responseFormat in ResponseCache keys", () => {
    const cache = new ResponseCache();
    const base: ProviderChatRequest = { messages: [{ role: "user", content: "hi" }] };
    const kBase = cache.generateKey(base, "openai");
    const kCacheCtrl = cache.generateKey({ ...base, cacheControl: true }, "anthropic");
    const kJson = cache.generateKey(
      { ...base, responseFormat: { type: "json_object" } },
      "openai"
    );
    expect(kBase).not.toBe(kJson);
    expect(kCacheCtrl).not.toBe(
      cache.generateKey({ ...base, cacheControl: false }, "anthropic")
    );
  });

  it("records cache and reasoning token breakdown in OTel hooks", () => {
    const attrs: Record<string, unknown> = {};
    const counterAdds: Array<{ val: number; attrs?: Record<string, unknown> }> = [];
    const hooks = createOTelHooks({
      tracer: {
        startSpan: () => ({
          setAttribute: (k, v) => {
            attrs[k] = v;
          },
          end: () => {},
        }),
      },
      meter: {
        createCounter: () => ({
          add: (val, a) => counterAdds.push({ val, attrs: a }),
        }),
        createHistogram: () => ({ record: () => {} }),
      },
    });
    hooks.onRequestStart?.({
      requestId: "req1",
      protocol: "anthropic",
      streaming: false,
      messageCount: 1,
    });
    hooks.onRequestEnd?.({
      requestId: "req1",
      protocol: "anthropic",
      streaming: false,
      durationMs: 120,
      usage: {
        promptTokens: 300,
        completionTokens: 50,
        cachedTokens: 250,
        cacheCreationTokens: 20,
        reasoningTokens: 15,
      },
    });
    expect(attrs["gen_ai.usage.cache_read_input_tokens"]).toBe(250);
    expect(attrs["gen_ai.usage.cache_creation_input_tokens"]).toBe(20);
    expect(attrs["gen_ai.usage.reasoning_tokens"]).toBe(15);
    expect(counterAdds.some((c) => c.attrs?.token_type === "cache_read" && c.val === 250)).toBe(
      true
    );
    expect(counterAdds.some((c) => c.attrs?.token_type === "reasoning" && c.val === 15)).toBe(true);
  });

  it("executes tool calls in parallel preserving order and enforces toolTimeoutMs", async () => {
    let round = 0;
    const provider: IProvider = {
      protocol: "mock",
      chat: async () => {
        round++;
        if (round === 1) {
          return {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "c1", name: "slow_a", arguments: {} },
              { id: "c2", name: "fast_b", arguments: {} },
              { id: "c3", name: "hang_c", arguments: {} },
            ],
          };
        }
        return { role: "assistant", content: "done" };
      },
      chatStream: async () => (async function* () {})(),
    };

    const finished: string[] = [];
    const session = new Session({
      userId: "u1",
      sessionId: "parallel_tools",
      storage: new MemoryStorage(),
      provider,
      parallelToolCalls: true,
      toolTimeoutMs: 60,
      tools: [
        {
          name: "slow_a",
          execute: async () => {
            await new Promise((r) => setTimeout(r, 30));
            finished.push("a");
            return "A";
          },
        },
        {
          name: "fast_b",
          execute: async () => {
            await new Promise((r) => setTimeout(r, 5));
            finished.push("b");
            return "B";
          },
        },
        {
          name: "hang_c",
          execute: async () => {
            await new Promise((r) => setTimeout(r, 500));
            return "C";
          },
        },
      ],
    });

    const res = await session.chat("run all");
    expect(res.content).toBe("done");
    // fast_b finishes before slow_a when executed in parallel
    expect(finished).toEqual(["b", "a"]);
    const history = await session.getHistory();
    const toolMsgs = history.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(["c1", "c2", "c3"]);
    expect(toolMsgs[0].content).toBe("A");
    expect(toolMsgs[1].content).toBe("B");
    expect(String(toolMsgs[2].content)).toContain("timed out");
  });

  it("calibrates ContextManager token estimation from actual provider usage", () => {
    const cm = new ContextManager({ maxContextTokens: 4096 });
    expect(cm.getCalibrationFactor("u1\0s1")).toBe(1);
    cm.recordActualUsage(100, 200, "u1\0s1");
    expect(cm.getCalibrationFactor("u1\0s1")).toBe(2);
    // EMA smooths subsequent readings and clamps extreme ratios
    cm.recordActualUsage(100, 1000, "u1\0s1");
    expect(cm.getCalibrationFactor("u1\0s1")).toBeCloseTo(2 * 0.7 + 2.5 * 0.3, 5);
  });

  it("exports runtime-agnostic MemoryManager from ai-session/core without node imports", async () => {
    const hash = computeMemoryContentHash("Hello   World");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const mgr = new CoreMemoryManager(new InMemoryMemoryStorage());
    await mgr.init();
    const tag = parseScopedTag("prefs", "u_core");
    const res = await mgr.ingest({
      tags: [tag],
      summary: "User prefers dark mode",
      kind: "preference",
      importance: 0.8,
      keywords: ["dark", "mode"],
    });
    expect(res).toHaveLength(1);
    const found = await mgr.retriever.retrieve({
      query: "dark mode",
      readTags: [tag],
    });
    expect(found.memories.length).toBeGreaterThan(0);
    await mgr.close();
  });

  it("logs CachedStorage CAS fallback via injected logger instead of console.warn", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const loggerWarn = vi.fn();
    const underlying: IStorage = {
      saveSession: async () => {},
      loadSession: async () => null,
      updateSession: async () => {},
      deleteSession: async () => false,
      listSessions: async () => [],
    };
    const cached = new CachedStorage(underlying, { logger: { warn: loggerWarn } });
    await cached.compareAndSwapSession(
      {
        userId: "u1",
        sessionId: "s1",
        messages: [],
        createdAt: 1,
        updatedAt: 1,
      },
      0
    );
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("aborts underlying tool AbortSignal on timeout and forwards AIClient cacheControl", async () => {
    let seenAborted = false;
    let capturedCacheControl: boolean | undefined;
    const provider: IProvider = {
      protocol: "mock",
      chat: async (req) => {
        capturedCacheControl = req.cacheControl;
        if (!req.messages.some((m) => m.role === "tool")) {
          return {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "t1", name: "slow_fetch", arguments: {} }],
          };
        }
        return { role: "assistant", content: "recovered" };
      },
      chatStream: async () => (async function* () {})(),
    };

    const ai = new AIClient({
      provider,
      storage: new MemoryStorage(),
      cacheControl: true,
    });
    const session = ai.session({
      userId: "u1",
      sessionId: "abort_tool",
      toolTimeoutMs: 25,
      tools: [
        {
          name: "slow_fetch",
          execute: async (_args, ctx) => {
            await new Promise<void>((resolve) => {
              const onAbort = () => {
                seenAborted = true;
                resolve();
              };
              ctx.signal?.addEventListener("abort", onAbort, { once: true });
              setTimeout(resolve, 200);
            });
            return "late";
          },
        },
      ],
    });
    const res = await session.chat("go");
    expect(res.content).toBe("recovered");
    expect(seenAborted).toBe(true);
    expect(capturedCacheControl).toBe(true);
    ai.close();
  });

  it("adds cache_control breakpoint to last Anthropic tool definition and expands Gemini $ref/$defs", async () => {
    let anthBody: any;
    const anth = new AnthropicProvider({
      protocol: "anthropic",
      baseUrl: "https://mock.anthropic.local",
      apiKey: "k",
      model: "claude-sonnet-4",
      fetch: async (_url, init) => {
        anthBody = JSON.parse(String(init?.body));
        return makeJsonResponse({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
      },
    });
    await anth.chat({
      system: "sys",
      cacheControl: true,
      tools: [
        { name: "t1", parameters: { type: "object" } },
        { name: "t2", parameters: { type: "object" } },
      ],
      messages: [{ role: "user", content: "hi" }],
    });
    expect(anthBody.tools[0].cache_control).toBeUndefined();
    expect(anthBody.tools[1].cache_control).toEqual({ type: "ephemeral" });

    let gemBody: any;
    const gem = new GeminiProvider({
      protocol: "gemini",
      baseUrl: "https://mock.gemini.local",
      apiKey: "k",
      model: "gemini-2.5-flash",
      fetch: async (_url, init) => {
        gemBody = JSON.parse(String(init?.body));
        return makeJsonResponse({
          candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "STOP" }],
        });
      },
    });
    await gem.chat({
      messages: [{ role: "user", content: "hi" }],
      responseFormat: {
        type: "json_schema",
        schema: {
          $defs: {
            Address: {
              type: "object",
              properties: { city: { type: "string" } },
              additionalProperties: false,
            },
          },
          type: "object",
          properties: {
            addr: { $ref: "#/$defs/Address" },
          },
        },
      },
    });
    expect(gemBody.generationConfig.responseSchema).toEqual({
      type: "object",
      properties: {
        addr: { type: "object", properties: { city: { type: "string" } } },
      },
    });
  });

  it("calibrates ContextManager usage from both chatJson() and stream()", async () => {
    const cm = new ContextManager({ maxContextTokens: 4096 });
    const provider: IProvider = {
      protocol: "mock",
      chat: async () => ({
        role: "assistant",
        content: '{"ok":true}',
        usage: { promptTokens: 200, completionTokens: 10, totalTokens: 210 },
      }),
      chatStream: async () =>
        (async function* () {
          yield {
            delta: "hi",
            role: "assistant" as const,
            done: true,
            usage: { promptTokens: 180, completionTokens: 5, totalTokens: 185 },
          };
        })(),
    };
    const s = new Session({
      userId: "u_cal",
      sessionId: "s_cal",
      storage: new MemoryStorage(),
      provider,
      contextBuilder: cm,
    });
    await s.chatJson("A".repeat(400));
    const afterJson = cm.getCalibrationFactor("u_cal\0s_cal");
    expect(afterJson).not.toBe(1);

    const stream = await s.stream("B".repeat(400));
    await stream.text();
    const afterStream = cm.getCalibrationFactor("u_cal\0s_cal");
    expect(afterStream).not.toBe(afterJson);
  });
});
