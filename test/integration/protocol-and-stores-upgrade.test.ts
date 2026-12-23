import { describe, it, expect } from "vitest";
import {
  AnthropicProvider,
  GeminiProvider,
  OpenAICompatibleProvider,
  PostgresKnowledgeStore,
  PostgresMemoryStorage,
  createAudioPart,
  createDocumentPart,
  type PgLikePool,
} from "../../src/core.js";

function makeJsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function makeSseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const ev of events) controller.enqueue(encoder.encode(ev));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

describe("Protocol Expansion & Postgres Companion Stores", () => {
  it("supports OpenAI Responses API for chat() and chatStream()", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const provider = new OpenAICompatibleProvider({
      protocol: "openai",
      apiMode: "responses",
      baseUrl: "https://api.openai.local/v1",
      apiKey: "test",
      model: "gpt-5",
      fetch: async (url, init) => {
        capturedUrl = String(url);
        capturedBody = JSON.parse(String(init?.body));
        if (capturedBody.stream) {
          return makeSseResponse([
            'data: {"type":"response.reasoning_summary_text.delta","delta":"thinking..."}\n\n',
            'data: {"type":"response.output_text.delta","delta":"Hel"}\n\n',
            'data: {"type":"response.output_text.delta","delta":"lo!"}\n\n',
            'data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"fc_1","name":"ping","arguments":"{\\"ok\\":true}"}}\n\n',
            'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":40,"output_tokens":15,"total_tokens":55,"input_tokens_details":{"cached_tokens":20},"output_tokens_details":{"reasoning_tokens":5}}}}\n\n',
          ]);
        }
        return makeJsonResponse({
          status: "completed",
          output: [
            { type: "reasoning", summary: [{ text: "step1" }] },
            { type: "message", content: [{ type: "output_text", text: "Hello Responses" }] },
          ],
          usage: {
            input_tokens: 50,
            output_tokens: 20,
            total_tokens: 70,
            input_tokens_details: { cached_tokens: 30 },
            output_tokens_details: { reasoning_tokens: 8 },
          },
        });
      },
    });

    const res = await provider.chat({
      system: "Be brief",
      reasoning: "low",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Analyze" },
            createDocumentPart(new Uint8Array([37, 80, 68, 70]), { filename: "a.pdf" }),
            createAudioPart(new Uint8Array([1, 2, 3]), { format: "wav" }),
          ],
        },
      ],
      responseFormat: {
        type: "json_schema",
        name: "out",
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
      },
    });
    expect(capturedUrl).toBe("https://api.openai.local/v1/responses");
    expect(capturedBody.instructions).toBe("Be brief");
    expect(capturedBody.reasoning).toEqual({ effort: "low" });
    expect((capturedBody.text as { format: { type: string } }).format.type).toBe("json_schema");
    expect(res.content).toBe("Hello Responses");
    expect(res.reasoning).toBe("step1");
    expect(res.usage).toEqual({
      promptTokens: 50,
      completionTokens: 20,
      totalTokens: 70,
      cachedTokens: 30,
      reasoningTokens: 8,
    });

    const chunks = [];
    for await (const ch of await provider.chatStream({
      messages: [{ role: "user", content: "hi" }],
    })) {
      chunks.push(ch);
    }
    expect(chunks.map((c) => c.delta).join("")).toBe("Hello!");
    expect(chunks.some((c) => c.reasoning === "thinking...")).toBe(true);
    const done = chunks[chunks.length - 1];
    expect(done.done).toBe(true);
    expect(done.stopReason).toBe("tool_calls");
    expect(done.toolCalls?.[0]).toMatchObject({ id: "fc_1", name: "ping", arguments: { ok: true } });
    expect(done.usage?.cachedTokens).toBe(20);
    expect(done.usage?.reasoningTokens).toBe(5);
  });

  it("translates document/audio parts and adds Anthropic history-level cache_control breakpoint", async () => {
    let anthBody: Record<string, any> = {};
    const anth = new AnthropicProvider({
      protocol: "anthropic",
      baseUrl: "https://mock.anthropic.local",
      apiKey: "k",
      model: "claude-sonnet-4",
      cacheControl: true,
      fetch: async (_url, init) => {
        anthBody = JSON.parse(String(init?.body));
        return makeJsonResponse({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
      },
    });
    await anth.chat({
      system: "sys",
      messages: [
        { role: "user", content: [createDocumentPart(new Uint8Array([37, 80]), { filename: "x.pdf" })] },
        { role: "assistant", content: "previous answer" },
        { role: "user", content: "follow up" },
      ],
    });
    expect(anthBody.messages[0].content[0].type).toBe("document");
    // Penultimate turn gets history-level cache_control breakpoint
    expect(anthBody.messages[1].content[0].cache_control).toEqual({ type: "ephemeral" });

    let gemBody: Record<string, any> = {};
    const gem = new GeminiProvider({
      protocol: "gemini",
      baseUrl: "https://mock.gemini.local",
      apiKey: "k",
      model: "gemini-2.5-flash",
      fetch: async (_url, init) => {
        gemBody = JSON.parse(String(init?.body));
        return makeJsonResponse({
          candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        });
      },
    });
    await gem.chat({
      messages: [
        {
          role: "user",
          content: [
            createDocumentPart("https://example.com/doc.pdf"),
            createAudioPart("data:audio/mp3;base64,AAAA"),
          ],
        },
      ],
    });
    expect(gemBody.contents[0].parts[0]).toEqual({
      fileData: { fileUri: "https://example.com/doc.pdf", mimeType: "application/pdf" },
    });
    expect(gemBody.contents[0].parts[1]).toEqual({
      inlineData: { mimeType: "audio/mp3", data: "AAAA" },
    });
  });

  it("initializes and runs parameterized queries for PostgresMemoryStorage & PostgresKnowledgeStore", async () => {
    const executed: string[] = [];
    const pool: PgLikePool = {
      query: async (sql) => {
        executed.push(sql);
        if (sql.includes("SELECT COUNT(*)")) return { rows: [{ cnt: "0" } as any], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
    };
    const mem = new PostgresMemoryStorage(pool);
    await mem.init();
    expect(executed.some((s) => s.includes("search_tsv tsvector GENERATED ALWAYS"))).toBe(true);
    expect(executed.some((s) => s.includes("USING GIN (search_tsv)"))).toBe(true);
    await mem.pruneEvents({ maxEvents: 100 });

    const kb = new PostgresKnowledgeStore(pool);
    await kb.init();
    const stats = await kb.getStats();
    expect(stats.kb.hasFTS5).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS ai_kb_chunks"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS ai_tag_kb_chunks"))).toBe(true);
  });
});
