import { describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "../../../src/index.js";

describe("OpenAI Responses API built-in + function tool merging", () => {
  it("merges built-in tools (e.g. web_search) with request.tools and deduplicates function names", async () => {
    let sentBody: Record<string, unknown> | undefined;
    const mockFetch: typeof fetch = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "resp_1",
          status: "completed",
          output: [
            { type: "web_search_call", id: "ws_1", status: "completed" },
            {
              type: "function_call",
              call_id: "call_1",
              name: "search_places",
              arguments: JSON.stringify({ query: "sushi" }),
            },
            {
              type: "message",
              content: [{ type: "output_text", text: "Checking nearby places." }],
            },
          ],
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const provider = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-4o",
      fetch: mockFetch,
    });

    const res = await provider.chat({
      messages: [{ role: "user", content: "Find top sushi and check news" }],
      tools: [
        {
          name: "search_places",
          description: "Search places",
          parameters: { type: "object", properties: { query: { type: "string" } } },
        },
        {
          name: "custom_override",
          description: "Old desc",
          parameters: { type: "object", properties: {} },
        },
      ],
      customOptions: {
        tools: [
          { type: "web_search" },
          {
            type: "function",
            name: "custom_override",
            description: "Explicit desc",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
    });

    expect(sentBody?.tools).toEqual([
      { type: "web_search" },
      {
        type: "function",
        name: "custom_override",
        description: "Explicit desc",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "search_places",
        description: "Search places",
        parameters: { type: "object", properties: { query: { type: "string" } } },
      },
    ]);

    // Server-side web_search_call is ignored cleanly; function_call + text are parsed
    expect(res.toolCalls).toEqual([
      {
        id: "call_1",
        name: "search_places",
        arguments: { query: "sushi" },
        rawArguments: JSON.stringify({ query: "sushi" }),
      },
    ]);
    expect(res.content).toBe("Checking nearby places.");
    expect(res.stopReason).toBe("tool_calls");
  });

  it("merges built-in tools with request.tools during streaming", async () => {
    let sentBody: Record<string, unknown> | undefined;
    const sse =
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"web_search_call","id":"ws_1","status":"completed"}}\n\n' +
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello from search"}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":3,"total_tokens":8}}}\n\n';

    const mockFetch: typeof fetch = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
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
      model: "gpt-4o",
      fetch: mockFetch,
    });

    const stream = await provider.chatStream({
      messages: [{ role: "user", content: "Search latest info" }],
      tools: [
        { name: "get_place_details", description: "Get details", parameters: { type: "object", properties: {} } },
      ],
      customOptions: { tools: [{ type: "web_search" }] },
    });

    let text = "";
    for await (const chunk of stream) {
      text += chunk.delta;
    }

    expect(sentBody?.tools).toEqual([
      { type: "web_search" },
      {
        type: "function",
        name: "get_place_details",
        description: "Get details",
        parameters: { type: "object", properties: {} },
      },
    ]);
    expect(text).toBe("Hello from search");
  });
});
