import { describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "../../../src/index.js";

describe("OpenAI temperature unsupported_parameter fallback", () => {
  it("retries responses chat() without temperature and caches unsupported (apiMode, model)", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body.temperature !== undefined) {
        return new Response(
          JSON.stringify({
            error: {
              code: "unsupported_parameter",
              message: "Unsupported parameter: 'temperature' is not supported with this model.",
              param: "temperature",
              type: "invalid_request_error",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          id: "resp_ok",
          status: "completed",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "OK" }],
            },
          ],
          usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const provider = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "reasoning-model",
      fetch: mockFetch,
    });

    const first = await provider.chat({
      messages: [{ role: "user", content: "hi" }],
      temperature: 0,
    });
    expect(first.content).toBe("OK");
    expect(bodies.length).toBe(2);
    expect(bodies[0]?.temperature).toBe(0);
    expect("temperature" in bodies[1]!).toBe(false);

    // Second call skips temperature immediately without hitting 400
    const second = await provider.chat({
      messages: [{ role: "user", content: "hi again" }],
      temperature: 0.2,
    });
    expect(second.content).toBe("OK");
    expect(bodies.length).toBe(3);
    expect("temperature" in bodies[2]!).toBe(false);
  });

  it("retries responses chatStream() without temperature", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const sse =
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"stream-ok"}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body.temperature !== undefined) {
        return new Response(
          JSON.stringify({
            error: {
              code: "unsupported_parameter",
              message: "Unsupported parameter: 'temperature' is not supported with this model.",
              param: "temperature",
              type: "invalid_request_error",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const provider = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "reasoning-model",
      fetch: mockFetch,
    });

    const stream = await provider.chatStream({
      messages: [{ role: "user", content: "stream" }],
      temperature: 0,
    });
    let text = "";
    for await (const chunk of stream) text += chunk.delta;

    expect(text).toBe("stream-ok");
    expect(bodies.length).toBe(2);
    expect(bodies[0]?.temperature).toBe(0);
    expect("temperature" in bodies[1]!).toBe(false);
  });

  it("retries chat-completions chat() without temperature on unsupported_value", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body.temperature !== undefined) {
        return new Response(
          JSON.stringify({
            error: {
              code: "unsupported_value",
              message: "Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported.",
              param: "temperature",
              type: "invalid_request_error",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "cc-ok" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const provider = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "chat-completions",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "reasoning-cc",
      fetch: mockFetch,
    });

    const res = await provider.chat({
      messages: [{ role: "user", content: "hi" }],
      temperature: 0,
    });
    expect(res.content).toBe("cc-ok");
    expect(bodies.length).toBe(2);
    expect(bodies[0]?.temperature).toBe(0);
    expect("temperature" in bodies[1]!).toBe(false);
  });

  it("does not retry unrelated 400 errors", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          error: {
            code: "invalid_request_error",
            message: "Invalid model specified.",
            param: "model",
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    };

    const provider = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "bad-model",
      fetch: mockFetch,
    });

    await expect(
      provider.chat({
        messages: [{ role: "user", content: "hi" }],
        temperature: 0,
      })
    ).rejects.toThrow(/Invalid model specified/);
    expect(calls).toBe(1);
  });
});
