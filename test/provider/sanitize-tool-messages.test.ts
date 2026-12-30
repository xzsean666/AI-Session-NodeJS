import { describe, expect, it } from "vitest";
import { sanitizeUnmatchedToolMessages } from "../../src/provider/utils.js";
import { buildResponsesPayload } from "../../src/provider/openai-responses.js";
import { AIClient } from "../../src/client/ai-client.js";
import type { IProvider } from "../../src/provider/provider.js";
import type { ChatMessage, ProviderChatRequest, ProviderChunkResponse } from "../../src/types/provider.js";
import { MemoryStorage } from "../../src/storage/memory-storage.js";

describe("sanitizeUnmatchedToolMessages", () => {
  it("returns original array reference when all tool calls are properly paired", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Check weather" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Tokyo" } }],
      },
      { role: "tool", toolCallId: "call_1", name: "get_weather", content: '{"temp":20}' },
      { role: "assistant", content: "It is 20C in Tokyo." },
    ];
    expect(sanitizeUnmatchedToolMessages(messages)).toBe(messages);
  });

  it("strips dangling assistant toolCalls and keeps visible text content", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Hello" },
      {
        role: "assistant",
        content: "Checking...",
        toolCalls: [{ id: "call_orphan", name: "lookup", arguments: {} }],
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_orphan_empty", name: "lookup", arguments: {} }],
      },
    ];
    const sanitized = sanitizeUnmatchedToolMessages(messages);
    expect(sanitized).toEqual([
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Checking...", toolCalls: undefined },
    ]);
  });

  it("keeps paired calls within a parallel batch while dropping unmatched ones and orphaned tool outputs", () => {
    const messages: ChatMessage[] = [
      { role: "tool", toolCallId: "call_early", name: "fn", content: "{}" },
      { role: "user", content: "Run both" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "call_ok", name: "a", arguments: {} },
          { id: "call_missing", name: "b", arguments: {} },
        ],
      },
      { role: "tool", toolCallId: "call_ok", name: "a", content: '{"ok":true}' },
      { role: "tool", toolCallId: "call_stray", name: "c", content: "{}" },
    ];
    const sanitized = sanitizeUnmatchedToolMessages(messages);
    expect(sanitized).toEqual([
      { role: "user", content: "Run both" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_ok", name: "a", arguments: {} }],
      },
      { role: "tool", toolCallId: "call_ok", name: "a", content: '{"ok":true}' },
    ]);
  });

  it("prevents unmatched function_call items in buildResponsesPayload", () => {
    const payload = buildResponsesPayload({
      model: "gpt-test",
      request: {
        messages: [
          { role: "user", content: "Cancel all" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_done", name: "list", arguments: {} }],
          },
          { role: "tool", toolCallId: "call_done", name: "list", content: "[]" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_aborted", name: "list", arguments: {} }],
          },
        ],
      },
      customOptions: {},
      stream: false,
    });
    const input = payload.input as Array<Record<string, unknown>>;
    expect(input.some((i) => i.call_id === "call_done" && i.type === "function_call")).toBe(true);
    expect(input.some((i) => i.call_id === "call_done" && i.type === "function_call_output")).toBe(true);
    expect(input.some((i) => i.call_id === "call_aborted")).toBe(false);
  });

  it("does not persist dangling toolCalls when a stream is aborted mid-tool-round", async () => {
    const storage = new MemoryStorage();
    let round = 0;
    const provider: IProvider = {
      protocol: "mock",
      async chat() {
        return { role: "assistant", content: "ok", stopReason: "stop" };
      },
      async chatStream(_req: ProviderChatRequest): Promise<AsyncIterable<ProviderChunkResponse>> {
        round += 1;
        const current = round;
        return (async function* () {
          if (current === 1) {
            yield {
              delta: "",
              done: true,
              role: "assistant",
              toolCalls: [{ id: "call_mid_abort", name: "slow_tool", arguments: {} }],
              stopReason: "tool_calls",
            };
            return;
          }
          yield { delta: "done", done: true, role: "assistant" };
        })();
      },
    };

    const client = new AIClient({ storage, provider });
    const abortController = new AbortController();
    const session = client.session({
      userId: "u1",
      sessionId: "s_abort",
      tools: [
        {
          name: "slow_tool",
          description: "Aborts mid execution",
          parameters: { type: "object", properties: {} },
          async execute() {
            abortController.abort(new Error("client disconnected"));
            throw Object.assign(new Error("aborted"), { name: "AbortError" });
          },
        },
      ],
    });

    const stream = await session.stream("Run tool", {
      autoExecuteTools: true,
      signal: abortController.signal,
    });
    await expect(async () => {
      for await (const _chunk of stream) {
        // consume until abort
      }
    }).rejects.toThrow();

    const loaded = await client.loadSession("u1", "s_abort");
    const data = await loaded!.getData();
    const hasDanglingCall = data.messages.some(
      (m) => m.role === "assistant" && m.toolCalls?.some((tc) => tc.id === "call_mid_abort")
    );
    expect(hasDanglingCall).toBe(false);
  });
});
