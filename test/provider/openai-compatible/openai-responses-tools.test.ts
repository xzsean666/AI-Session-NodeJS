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
    const searchEvents: unknown[] = [];
    for await (const chunk of stream) {
      text += chunk.delta;
      if (chunk.searchEvent) searchEvents.push(chunk.searchEvent);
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
    expect(searchEvents).toEqual([
      { type: "web_search", callId: "ws_1", status: "completed" },
    ]);
  });

  it("extracts web_search lifecycle events and deduplicated url_citation annotations in stream and non-stream", async () => {
    const sse =
      'event: response.web_search_call.in_progress\ndata: {"type":"response.web_search_call.in_progress","item_id":"ws_42"}\n\n' +
      'event: response.web_search_call.searching\ndata: {"type":"response.web_search_call.searching","item_id":"ws_42"}\n\n' +
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"web_search_call","id":"ws_42","status":"completed","action":{"type":"search","query":"official FAQ","sources":[{"url":"https://example.com/faq","title":"FAQ"}]}}}\n\n' +
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Verified answer."}\n\n' +
      'event: response.output_text.annotation.added\ndata: {"type":"response.output_text.annotation.added","annotation":{"type":"url_citation","url":"https://example.com/faq","title":"FAQ","start_index":0,"end_index":8}}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"Verified answer.","annotations":[{"type":"url_citation","url":"https://example.com/faq","title":"FAQ"},{"type":"url_citation","url":"https://example.com/store","title":"Store"}]}]}],"usage":{"input_tokens":10,"output_tokens":4,"total_tokens":14}}}\n\n';

    const mockFetch: typeof fetch = async () =>
      new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });

    const provider = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-4o",
      fetch: mockFetch,
    });

    const stream = await provider.chatStream({
      messages: [{ role: "user", content: "Check FAQ" }],
      customOptions: { tools: [{ type: "web_search" }] },
    });

    const searchEvents: unknown[] = [];
    let finalCitations: unknown;
    for await (const chunk of stream) {
      if (chunk.searchEvent) searchEvents.push(chunk.searchEvent);
      if (chunk.done && chunk.citations) finalCitations = chunk.citations;
    }

    expect(searchEvents).toEqual([
      { type: "web_search", callId: "ws_42", status: "in_progress" },
      { type: "web_search", callId: "ws_42", status: "searching" },
      {
        type: "web_search",
        callId: "ws_42",
        status: "completed",
        query: "official FAQ",
        sources: [{ url: "https://example.com/faq", title: "FAQ" }],
      },
    ]);
    expect(finalCitations).toEqual([
      { url: "https://example.com/faq", title: "FAQ", startIndex: 0, endIndex: 8 },
      { url: "https://example.com/store", title: "Store" },
    ]);

    const nonStreamProvider = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-4o",
      fetch: async () =>
        new Response(
          JSON.stringify({
            status: "completed",
            output: [
              {
                type: "web_search_call",
                id: "ws_9",
                status: "completed",
                action: { query: "store hours" },
              },
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: "Open 24h.",
                    annotations: [
                      { type: "url_citation", url: "https://example.com/store", title: "Store" },
                      { type: "url_citation", url: "https://example.com/store", title: "Store" },
                    ],
                  },
                ],
              },
            ],
            usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });

    const nonStreamRes = await nonStreamProvider.chat({
      messages: [{ role: "user", content: "Hours?" }],
      customOptions: { tools: [{ type: "web_search" }] },
    });
    expect(nonStreamRes.searchEvents).toEqual([
      { type: "web_search", callId: "ws_9", status: "completed", query: "store hours" },
    ]);
    expect(nonStreamRes.citations).toEqual([
      { url: "https://example.com/store", title: "Store" },
    ]);
  });
});
