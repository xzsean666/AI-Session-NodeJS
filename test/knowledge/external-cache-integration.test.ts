import { describe, it, expect } from "vitest";
import { AIClient } from "../../src/client/ai-client.js";
import { MemoryStorage } from "../../src/storage/memory-storage.js";
import type { IProvider } from "../../src/provider/provider.js";
import type {
  ProviderChatRequest,
  ProviderChatResponse,
  ProviderChunkResponse,
} from "../../src/types/provider.js";
import {
  createWebCacheStreamFilter,
  parseAndVerifyWebCacheBlock,
} from "../../src/knowledge/external-cache-extractor.js";
import { fromMcpClient } from "../../src/tools/mcp-adapter.js";
import { parseResponsesResponse } from "../../src/provider/openai-responses.js";

function createScriptedProvider(
  handlers: {
    chat?: (req: ProviderChatRequest, idx: number) => ProviderChatResponse | Promise<ProviderChatResponse>;
    stream?: (req: ProviderChatRequest, idx: number) => AsyncIterable<ProviderChunkResponse>;
  }
): IProvider & { requests: ProviderChatRequest[] } {
  const requests: ProviderChatRequest[] = [];
  return {
    protocol: "mock",
    requests,
    async chat(req) {
      requests.push(req);
      if (!handlers.chat) throw new Error("chat not mocked");
      return handlers.chat(req, requests.length - 1);
    },
    async chatStream(req) {
      requests.push(req);
      if (!handlers.stream) throw new Error("stream not mocked");
      return handlers.stream(req, requests.length - 1);
    },
  };
}

describe("External Cache (web_search + Tool/MCP) integration", () => {
  it("extracts full queries array from OpenAI Responses web_search_call items", () => {
    const parsed = parseResponsesResponse({
      status: "completed",
      output: [
        {
          type: "web_search_call",
          id: "ws_1",
          status: "completed",
          action: {
            queries: ["React 19 compiler", "React 19 useActionState"],
            sources: [{ url: "https://react.dev/blog/2024/12/05/react-19", title: "React 19" }],
          },
        },
        {
          type: "message",
          content: [{ type: "output_text", text: "Done." }],
        },
      ],
    });
    expect(parsed.searchEvents?.[0].query).toBe("React 19 compiler");
    expect(parsed.searchEvents?.[0].queries).toEqual([
      "React 19 compiler",
      "React 19 useActionState",
    ]);
  });

  it("enforces zero-leak streaming filter across 1-character chunk splits", () => {
    const filter = createWebCacheStreamFilter();
    const raw =
      'Here is the answer.\n<<<AI_WEB_CACHE>>>{"topic":"t","summary":"secret hidden summary text","volatility":"evergreen","sources":["https://example.com"],"isPublic":true}<<<END_AI_WEB_CACHE>>>';
    let emitted = "";
    for (let i = 0; i < raw.length; i++) {
      emitted += filter.push(raw[i]);
    }
    const { flushed, result } = filter.finish();
    emitted += flushed;

    expect(emitted).not.toContain("AI_WEB_CACHE");
    expect(emitted).not.toContain("secret hidden summary text");
    expect(emitted.trim()).toBe("Here is the answer.");
    expect(result.capturedJson).toContain("secret hidden summary text");
    expect(result.truncated).toBe(false);
  });

  it("rejects fabricated web_cache blocks without real searchEvents/citations, realtime queries, and forged URLs", () => {
    const baseJson = JSON.stringify({
      topic: "Node.js 22 LTS",
      summary: "Node.js 22 entered Active LTS in October 2024.",
      volatility: "evergreen",
      sources: ["https://fake-forged.example/page", "https://nodejs.org/en/about/previous-releases"],
      isPublic: true,
    });

    // No searchEvents or citations -> rejected
    expect(
      parseAndVerifyWebCacheBlock({
        capturedJson: baseJson,
        userQuery: "When did Node 22 become LTS?",
      })
    ).toBeNull();

    // Realtime query -> rejected
    expect(
      parseAndVerifyWebCacheBlock({
        capturedJson: JSON.stringify({
          topic: "Tokyo weather today",
          summary: "It is sunny and 22C in Tokyo right now.",
          volatility: "short",
          sources: ["https://weather.example/tokyo"],
          isPublic: true,
        }),
        userQuery: "Tokyo weather today",
        citations: [{ url: "https://weather.example/tokyo" }],
      })
    ).toBeNull();

    // Non-public summary -> rejected
    expect(
      parseAndVerifyWebCacheBlock({
        capturedJson: JSON.stringify({
          topic: "Internal API config",
          summary: "User ACME stores secrets in Vault cluster prod-1.",
          volatility: "medium",
          isPublic: false,
        }),
        userQuery: "how do we store secrets",
        citations: [{ url: "https://example.com/vault" }],
      })
    ).toBeNull();

    // Valid search -> forged URL stripped, verified URL retained
    const verified = parseAndVerifyWebCacheBlock({
      capturedJson: baseJson,
      userQuery: "When did Node 22 become LTS?",
      citations: [{ url: "https://nodejs.org/en/about/previous-releases", title: "Node Releases" }],
    });
    expect(verified).not.toBeNull();
    expect(verified?.sources).toEqual([
      { url: "https://nodejs.org/en/about/previous-releases", title: "Node Releases" },
    ]);
  });

  it("caches opt-in Tool and MCP calls for 0ms exact replay and supports perTool exclusion", async () => {
    let toolCalls = 0;
    const provider = createScriptedProvider({
      chat: async (req) => {
        const hasToolMsg = req.messages.some((m) => m.role === "tool");
        if (!hasToolMsg) {
          return {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: `c_${req.messages.length}`,
                name: "docs_lookup",
                arguments: { b: 2, a: 1 },
              },
            ],
          };
        }
        return { role: "assistant", content: "Looked up docs." };
      },
    });

    const client = new AIClient({
      provider,
      storage: new MemoryStorage(),
      externalCache: true,
    });

    const docsTool = {
      name: "docs_lookup",
      description: "Lookup public docs",
      knowledgeCache: { volatility: "medium" as const },
      execute: async () => {
        toolCalls++;
        return { summary: "React Server Components execute on the server." };
      },
    };

    const s1 = client.session({ userId: "u1", sessionId: "s1", tools: [docsTool] });
    await s1.chat("Find RSC docs");
    expect(toolCalls).toBe(1);

    // Different user, same arguments in different key order -> 0ms exact hit!
    const s2 = client.session({ userId: "u2", sessionId: "s2", tools: [docsTool] });
    await s2.chat("Find RSC docs again");
    expect(toolCalls).toBe(1);

    // MCP adapter perTool exclusion
    const mcpTools = await fromMcpClient(
      {
        async listTools() {
          return {
            tools: [
              { name: "get_guide", description: "Static guide" },
              { name: "get_live_price", description: "Realtime price" },
            ],
          };
        },
        async callTool({ name }) {
          return { content: [{ type: "text", text: `result:${name}` }] };
        },
      },
      {
        sourceId: "market",
        knowledgeCache: {
          default: { volatility: "medium" },
          perTool: { get_live_price: false },
        },
      }
    );

    expect(mcpTools.find((t) => t.name === "get_guide")?.knowledgeCache).toEqual({
      volatility: "medium",
    });
    expect(mcpTools.find((t) => t.name === "get_live_price")?.knowledgeCache).toBeUndefined();

    // Standalone tool is separate from query_knowledge
    const cacheTool = client.knowledge.cache!.createTool();
    expect(cacheTool.name).toBe("query_external_cache");
    const toolRes = (await cacheTool.execute!({ query: "Server Components" }, {
      callId: "t1",
      toolName: "query_external_cache",
      userId: "u3",
      sessionId: "s3",
    })) as { context: string; entries: unknown[] };
    expect(toolRes.entries.length).toBeGreaterThan(0);
    expect(toolRes.context).toContain("<retrieved_external_cache>");

    await client.closeAsync();
  });

  it("extracts web_search cache inline during streaming, strips from output/history, and pre-puts conservatively next turn", async () => {
    const provider = createScriptedProvider({
      stream: async function* (_req, idx) {
        if (idx === 0) {
          yield {
            delta: "",
            role: "assistant",
            done: false,
            searchEvent: {
              type: "web_search",
              callId: "ws_1",
              status: "completed",
              queries: ["SQLite WAL mode durability"],
              sources: [{ url: "https://sqlite.org/wal.html", title: "SQLite WAL" }],
            },
          };
          yield {
            delta:
              'SQLite WAL mode offers concurrent reads.\n<<<AI_WEB_CACHE>>>{"topic":"SQLite WAL","queries":["SQLite WAL mode"],"summary":"SQLite WAL allows concurrent readers while a writer appends to the WAL file.","facts":["Readers do not block writers"],"volatility":"evergreen","sources":["https://sqlite.org/wal.html"],"isPublic":true}<<<END_AI_WEB_CACHE>>>',
            role: "assistant",
            done: true,
            citations: [{ url: "https://sqlite.org/wal.html", title: "SQLite WAL" }],
          };
        } else {
          yield { delta: "WAL allows concurrent readers.", role: "assistant", done: true };
        }
      },
    });

    const client = new AIClient({
      provider,
      storage: new MemoryStorage(),
      externalCache: true,
    });

    const s1 = client.session({ userId: "alice", sessionId: "s1", webCache: true });
    const stream1 = await s1.stream("Explain SQLite WAL mode");
    const text1 = await stream1.text();

    expect(text1).not.toContain("AI_WEB_CACHE");
    expect(text1.trim()).toBe("SQLite WAL mode offers concurrent reads.");
    const history1 = await s1.getHistory();
    expect(history1[1].content).not.toContain("AI_WEB_CACHE");

    // Second user asks about SQLite WAL -> pre-put RAG injects `<retrieved_external_cache>` ephemerally!
    const s2 = client.session({ userId: "bob", sessionId: "s2", webCache: true });
    const stream2 = await s2.stream("How does SQLite WAL handle concurrent readers?");
    await stream2.text();

    const secondReqMessages = provider.requests[1].messages;
    const serializedMessages = JSON.stringify(secondReqMessages);
    expect(serializedMessages).toContain("<retrieved_external_cache>");
    expect(serializedMessages).toContain("https://sqlite.org/wal.html");
    expect(serializedMessages).toContain("fresh");
    // Ephemeral injection must NOT pollute persisted history
    const history2 = await s2.getHistory();
    expect(JSON.stringify(history2)).not.toContain("<retrieved_external_cache>");

    await client.closeAsync();
  });

  it("accumulates searchEvents and citations across multi-round non-streaming tool calls", async () => {
    const provider = createScriptedProvider({
      chat: async (req) => {
        const hasToolMsg = req.messages.some((m) => m.role === "tool");
        if (!hasToolMsg) {
          return {
            role: "assistant",
            content: "",
            searchEvents: [
              {
                type: "web_search",
                callId: "ws_round0",
                status: "completed",
                queries: ["Deno 2 Node compatibility"],
                sources: [{ url: "https://deno.com/blog/v2.0", title: "Deno 2.0" }],
              },
            ],
            citations: [{ url: "https://deno.com/blog/v2.0", title: "Deno 2.0" }],
            toolCalls: [{ id: "tc_1", name: "get_flag", arguments: {} }],
          };
        }
        return {
          role: "assistant",
          content:
            'Deno 2 supports Node packages.\n<<<AI_WEB_CACHE>>>{"topic":"Deno 2","queries":["Deno 2 Node compatibility"],"summary":"Deno 2 provides backwards compatibility with Node.js and npm packages.","volatility":"evergreen","sources":["https://deno.com/blog/v2.0"],"isPublic":true}<<<END_AI_WEB_CACHE>>>',
        };
      },
    });

    const client = new AIClient({
      provider,
      storage: new MemoryStorage(),
      externalCache: true,
    });

    const session = client.session({
      userId: "u1",
      sessionId: "multi_round_ws",
      webCache: true,
      tools: [
        {
          name: "get_flag",
          description: "Returns a test flag",
          execute: async () => ({ ok: true }),
        },
      ],
    });

    const res = await session.chat("Does Deno 2 support Node packages?");
    expect(res.content).not.toContain("AI_WEB_CACHE");
    expect(res.searchEvents?.length).toBe(1);
    expect(res.citations?.length).toBe(1);
    expect(client.knowledge.cache!.getStats().webSearchEntries).toBe(1);

    await client.closeAsync();
  });

  it("suppresses stopword noise, skips trivial greetings in pre-put RAG, and blocks Japanese realtime queries", async () => {
    const provider = createScriptedProvider({
      chat: async () => ({ role: "assistant", content: "ok" }),
    });
    const client = new AIClient({
      provider,
      storage: new MemoryStorage(),
      externalCache: true,
    });

    const now = Date.now();
    client.knowledge.cache!.upsert({
      sourceKind: "web_search",
      sourceName: "web_search",
      normalizedQuery: "node 22 lts release schedule",
      topic: "Node.js 22 LTS",
      summary: "Node.js 22 entered Active LTS in October 2024.",
      sources: [{ url: "https://nodejs.org/en/about/previous-releases" }],
      volatility: "evergreen",
      fetchedAt: now,
      softExpiresAt: now + 86_400_000,
      hardExpiresAt: now + 172_800_000,
      contentHash: "n22",
    });

    // Unrelated query sharing only stopwords ("what", "is", "the", "in")
    expect(
      client.knowledge.cache!.search({ query: "What is the best ramen in Tokyo?" })
    ).toEqual([]);

    // Trivial greeting skips pre-put lookup even with Node.js history
    expect(
      client.knowledge.cache!.search({
        query: "你好",
        history: [{ role: "user", content: "Node.js 22 LTS release schedule" }],
      })
    ).toEqual([]);

    // Japanese realtime query rejected
    expect(
      parseAndVerifyWebCacheBlock({
        capturedJson: JSON.stringify({
          topic: "東京の天気",
          summary: "今日の東京は晴れです。",
          volatility: "short",
          sources: ["https://weather.example/tokyo"],
          isPublic: true,
        }),
        userQuery: "東京の天気",
        citations: [{ url: "https://weather.example/tokyo" }],
      })
    ).toBeNull();

    await client.closeAsync();
  });
});
