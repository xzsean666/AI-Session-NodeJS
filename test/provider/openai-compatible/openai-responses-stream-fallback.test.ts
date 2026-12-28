import { describe, expect, it } from "vitest";
import { OpenAICompatibleProvider, ProviderError } from "../../../src/index.js";

function createProvider(sse: string) {
  const mockFetch: typeof fetch = async () =>
    new Response(sse, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  return new OpenAICompatibleProvider({
    protocol: "openai",
    apiMode: "responses",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test",
    model: "gpt-4o",
    fetch: mockFetch,
  });
}

describe("OpenAI Responses streaming fallback handling", () => {
  it("recovers text from response.output_text.done when delta events are omitted", async () => {
    const sse =
      'event: response.output_text.done\ndata: {"type":"response.output_text.done","text":"Fallback from output_text.done"}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"Fallback from output_text.done"}]}],"usage":{"input_tokens":5,"output_tokens":4,"total_tokens":9}}}\n\n';

    const provider = createProvider(sse);
    const stream = await provider.chatStream({
      messages: [{ role: "user", content: "hi" }],
    });

    let text = "";
    let stopReason: string | undefined;
    for await (const chunk of stream) {
      text += chunk.delta;
      if (chunk.done) stopReason = chunk.stopReason;
    }

    expect(text).toBe("Fallback from output_text.done");
    expect(stopReason).toBe("completed");
  });

  it("recovers text and deduplicates function_call items from response.completed when earlier events are skipped", async () => {
    const sse =
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","call_id":"call_9","name":"lookup","arguments":"{\\"q\\":\\"tokyo\\"}"},{"type":"message","content":[{"type":"output_text","text":"Completed fallback"}]}],"usage":{"input_tokens":8,"output_tokens":6,"total_tokens":14}}}\n\n';

    const provider = createProvider(sse);
    const stream = await provider.chatStream({
      messages: [{ role: "user", content: "lookup tokyo" }],
    });

    let text = "";
    let toolCalls: unknown;
    let stopReason: string | undefined;
    for await (const chunk of stream) {
      text += chunk.delta;
      if (chunk.done) {
        toolCalls = chunk.toolCalls;
        stopReason = chunk.stopReason;
      }
    }

    expect(text).toBe("Completed fallback");
    expect(stopReason).toBe("tool_calls");
    expect(toolCalls).toEqual([
      {
        id: "call_9",
        name: "lookup",
        arguments: { q: "tokyo" },
        rawArguments: '{"q":"tokyo"}',
      },
    ]);
  });

  it("surfaces response.incomplete stopReason and usage without dropping fallback text", async () => {
    const sse =
      'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"message","content":[{"type":"output_text","text":"Partial text"}]}],"usage":{"input_tokens":10,"output_tokens":100,"total_tokens":110}}}\n\n';

    const provider = createProvider(sse);
    const stream = await provider.chatStream({
      messages: [{ role: "user", content: "long" }],
    });

    let text = "";
    let stopReason: string | undefined;
    let totalTokens: number | undefined;
    for await (const chunk of stream) {
      text += chunk.delta;
      if (chunk.done) {
        stopReason = chunk.stopReason;
        totalTokens = chunk.usage?.totalTokens;
      }
    }

    expect(text).toBe("Partial text");
    expect(stopReason).toBe("incomplete:max_output_tokens");
    expect(totalTokens).toBe(110);
  });

  it("throws ProviderError on response.failed events", async () => {
    const sse =
      'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"message":"Upstream failure"}}}\n\n';

    const provider = createProvider(sse);
    const stream = await provider.chatStream({
      messages: [{ role: "user", content: "boom" }],
    });

    await expect(async () => {
      for await (const _chunk of stream) {
        // consume stream
      }
    }).rejects.toThrow(ProviderError);
  });

  it("does not duplicate text when response.output_text.delta was already emitted", async () => {
    const sse =
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello "}\n\n' +
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"world"}\n\n' +
      'event: response.output_text.done\ndata: {"type":"response.output_text.done","text":"Hello world"}\n\n' +
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"message","content":[{"type":"output_text","text":"Hello world"}]}}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"Hello world"}]}]}}\n\n';

    const provider = createProvider(sse);
    const stream = await provider.chatStream({
      messages: [{ role: "user", content: "greet" }],
    });

    let text = "";
    for await (const chunk of stream) {
      text += chunk.delta;
    }

    expect(text).toBe("Hello world");
  });
});
