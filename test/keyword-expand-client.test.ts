import { describe, expect, it, vi } from "vitest";
import {
  AIClient,
  InMemoryKnowledgeStore,
  InMemoryMemoryStorage,
  MemoryStorage,
  createRemoteKeywordExpander,
  type IProvider,
} from "../src/index.js";

function createMockProvider(): IProvider {
  return {
    chat: vi.fn().mockResolvedValue({ content: "ok", usage: { totalTokens: 5 } }),
    stream: vi.fn(),
  } as unknown as IProvider;
}

describe("keyword-expand-client", () => {
  it("expands via HTTP POST, caches repeated queries, skips greetings, and sends bearer auth", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          modelVersion: "fastembed:intfloat/multilingual-e5-small",
          terms: [
            { term: "refund", lang: "en", score: 0.91 },
            { term: "返金", lang: "ja", score: 0.88 },
          ],
          expandedQuery: "refund 返金",
          ingested: 0,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const expander = createRemoteKeywordExpander({
      baseUrl: "http://127.0.0.1:8787/",
      apiKey: "tok-123",
      namespace: "app1",
      langs: ["zh", "en", "ja"],
      topK: 6,
      minScore: 0.78,
      fetch: fetchMock as unknown as typeof fetch,
    });

    // Greeting skipped without hitting remote API
    expect(await expander.expandForTransform("你好！")).toBe("你好！");
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // First call hits remote API
    expect(await expander.expandForTransform("退款政策")).toBe("refund 返金");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:8787/v1/expand");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok-123");
    expect(JSON.parse(init.body)).toMatchObject({
      query: "退款政策",
      namespace: "app1",
      langs: ["zh", "en", "ja"],
      topK: 6,
      minScore: 0.78,
      autoIngest: false,
    });

    // Repeated call (case/whitespace normalized) hits LRU cache
    expect(await expander.expandForTransform("  退款政策  ")).toBe("refund 返金");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails open on HTTP error or network rejection", async () => {
    const onError = vi.fn();
    const failFetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const expander = createRemoteKeywordExpander({
      baseUrl: "http://127.0.0.1:8787",
      fetch: failFetch as unknown as typeof fetch,
      onError,
    });

    expect(await expander.expandForTransform("退款")).toBe("退款");
    expect(onError).toHaveBeenCalledTimes(1);

    const statusFetch = vi.fn().mockResolvedValue(new Response("boom", { status: 500 }));
    const expander500 = createRemoteKeywordExpander({
      baseUrl: "http://127.0.0.1:8787",
      fetch: statusFetch as unknown as typeof fetch,
      onError,
    });
    expect(await expander500.expandForTransform("退款")).toBe("退款");
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it("auto-enables cross-lingual KB retrieval when AIClient receives keywordExpand", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          modelVersion: "fastembed:intfloat/multilingual-e5-small",
          terms: [{ term: "refund", lang: "en", score: 0.92 }],
          expandedQuery: "refund return policy",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const ai = new AIClient({
      provider: createMockProvider(),
      storage: new MemoryStorage(),
      knowledge: { store: new InMemoryKnowledgeStore() },
      memory: { storage: new InMemoryMemoryStorage(), extractMode: "inline" },
      keywordExpand: {
        baseUrl: "http://127.0.0.1:8787",
        vectorSearch: false,
        fetch: fetchMock as unknown as typeof fetch,
      },
    });

    await ai.knowledge.kb.upsert({
      kbId: "billing",
      docId: "policy.md",
      content: "# Refund Policy\nVIP members may request a full refund within 30 days.",
    });

    // Chinese query matches English KB automatically via keywordExpand
    const hits = await ai.knowledge.kb.search({ kbs: ["billing"], query: "退款期限" });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].content).toContain("full refund within 30 days");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    ai.close();
  });

  it("composes user transformQuery with keywordExpand instead of overwriting it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          terms: [{ term: "cancellation", lang: "en", score: 0.85 }],
          expandedQuery: "cancellation",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const ai = new AIClient({
      provider: createMockProvider(),
      storage: new MemoryStorage(),
      knowledge: {
        store: new InMemoryKnowledgeStore(),
        transformQuery: () => "refund",
      },
      keywordExpand: {
        baseUrl: "http://127.0.0.1:8787",
        vectorSearch: false,
        fetch: fetchMock as unknown as typeof fetch,
      },
    });

    await ai.knowledge.kb.upsert({
      kbId: "billing",
      docId: "policy.md",
      content: "# Refund\nFull refund within 30 days.",
    });

    const hits = await ai.knowledge.kb.search({ kbs: ["billing"], query: "返金" });
    expect(hits.length).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    ai.close();
  });

  it("automatically syncs KB chunks and runs hybrid vectorSearch + embed by default", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body ?? "{}"));
      calls.push({ url, body });

      if (url.endsWith("/v1/kb/upsert")) {
        return new Response(JSON.stringify({ upserted: 1 }), { status: 200 });
      }
      if (url.endsWith("/v1/kb/delete")) {
        return new Response(JSON.stringify({ deleted: 1 }), { status: 200 });
      }
      if (url.endsWith("/v1/embed")) {
        return new Response(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3]] }), { status: 200 });
      }
      if (url.endsWith("/v1/expand")) {
        return new Response(JSON.stringify({ terms: [], expandedQuery: "" }), { status: 200 });
      }
      if (url.endsWith("/v1/kb/search")) {
        return new Response(
          JSON.stringify({
            chunks: [
              {
                pool: "kb",
                sourceId: "billing",
                docId: "policy.md",
                heading: "Refund Policy",
                content: "Full refund within 30 days.",
                tokens: 8,
                score: 0.89,
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const ai = new AIClient({
      provider: createMockProvider(),
      storage: new MemoryStorage(),
      knowledge: { store: new InMemoryKnowledgeStore() },
      keywordExpand: {
        baseUrl: "http://127.0.0.1:8787",
        vectorMinScore: 0.4,
        fetch: fetchMock as unknown as typeof fetch,
      },
    });

    await ai.knowledge.kb.upsert({
      kbId: "billing",
      docId: "policy.md",
      content: "# Refund Policy\nFull refund within 30 days.",
    });

    // Zero lexical overlap query still triggers via hybrid vectorSearch!
    const hits = await ai.knowledge.kb.search({
      kbs: ["billing"],
      query: "上周买的东西不想要了钱还能回来吗",
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].matchedBy).toContain("vector");
    expect(hits[0].content).toContain("Full refund within 30 days.");

    // Verify upsert & search calls were sent automatically
    expect(calls.some((c) => c.url.endsWith("/v1/kb/upsert"))).toBe(true);
    const searchCall = calls.find((c) => c.url.endsWith("/v1/kb/search"));
    expect(searchCall?.body).toMatchObject({
      pool: "kb",
      kbs: ["billing"],
      minScore: 0.4,
    });

    // Deleting a KB doc triggers fail-open vector delete
    ai.knowledge.kb.deleteDoc("billing", "policy.md");
    await Promise.resolve();
    expect(calls.some((c) => c.url.endsWith("/v1/kb/delete"))).toBe(true);

    // Direct embed helper works
    const expander = createRemoteKeywordExpander({
      baseUrl: "http://127.0.0.1:8787",
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(await expander.embed(["hello"])).toEqual([[0.1, 0.2, 0.3]]);

    ai.close();
  });
});
