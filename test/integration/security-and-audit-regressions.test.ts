import { describe, expect, it, vi } from "vitest";
import {
  AIClient,
  CachedProvider,
  ConflictError,
  InMemoryKnowledgeStore,
  KnowledgeService,
  LoadBalancedProvider,
  MemoryManager,
  MemoryStorage,
  MemoryStreamFilter,
  OpenAICompatibleProvider,
  ResponseCache,
  SQLiteKnowledgeStore,
  SQLiteMemoryStorage,
  SQLiteStorage,
  appendEndpointUrl,
  createOTelHooks,
  iterateSSEEvents,
  mergeHeaders,
  redactUrl,
} from "../../src/index.js";
import type { IProvider, ProviderChunkResponse } from "../../src/index.js";

describe("Security, Consistency & Reliability Audit Regressions", () => {
  it("preserves toolCalls and stopReason in CachedProvider.chatStream() and isolates cache by provider identity", async () => {
    const sharedCache = new ResponseCache();
    let calls = 0;
    const makeProvider = (model: string): IProvider => ({
      protocol: "openai",
      getCacheIdentity: () => ({ model, baseUrl: "https://api.example.com/v1" }),
      chat: async () => {
        calls++;
        return { role: "assistant", content: `reply:${model}` };
      },
      chatStream: async () => {
        calls++;
        return (async function* (): AsyncGenerator<ProviderChunkResponse> {
          yield { delta: "checking", role: "assistant", done: false };
          yield {
            delta: "",
            role: "assistant",
            done: true,
            stopReason: "tool_calls",
            toolCalls: [{ id: "tc_1", name: "lookup", arguments: { q: "ts" } }],
          };
        })();
      },
    });

    const pA = new CachedProvider(makeProvider("model-a"), sharedCache);
    const pB = new CachedProvider(makeProvider("model-b"), sharedCache);

    const stream1 = await pA.chatStream({ messages: [{ role: "user", content: "hi" }] });
    const chunks1 = [];
    for await (const c of stream1) chunks1.push(c);
    expect(chunks1.at(-1)?.toolCalls).toEqual([
      { id: "tc_1", name: "lookup", arguments: { q: "ts" } },
    ]);
    expect(chunks1.at(-1)?.stopReason).toBe("tool_calls");

    // Cache hit replays toolCalls and stopReason
    const stream2 = await pA.chatStream({ messages: [{ role: "user", content: "hi" }] });
    const chunks2 = [];
    for await (const c of stream2) chunks2.push(c);
    expect(calls).toBe(1);
    expect(chunks2.at(-1)?.cached).toBe(true);
    expect(chunks2.at(-1)?.toolCalls).toEqual([
      { id: "tc_1", name: "lookup", arguments: { q: "ts" } },
    ]);
    expect(chunks2.at(-1)?.stopReason).toBe("tool_calls");

    // Different model sharing the same ResponseCache must NOT collide
    const resB = await pB.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(calls).toBe(2);
    expect(resB.content).toBe("reply:model-b");
  });

  it("cancels underlying ReadableStream when iterateSSEEvents exits early", async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(encoder.encode('data: {"n":1}\n\ndata: {"n":2}\n\n'));
      },
      cancel: cancelSpy,
    });

    for await (const ev of iterateSSEEvents(stream)) {
      expect(ev.data).toBe('{"n":1}');
      break;
    }
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("handles URL query merging, header deduplication, and URL redaction safely", () => {
    expect(
      appendEndpointUrl("https://my.openai.azure.com/openai/deployments/gpt?api-version=2024-02-01", "/chat/completions")
    ).toBe("https://my.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=2024-02-01");

    const headers = mergeHeaders(
      { "Content-Type": "application/json", authorization: "Bearer old" },
      { Authorization: "Bearer new" }
    );
    expect(Object.keys(headers).filter((k) => k.toLowerCase() === "authorization")).toHaveLength(1);
    expect(Object.values(headers)).toContain("Bearer new");

    expect(redactUrl("https://proxy.test/v1?api_key=secret123&model=x")).toBe(
      "https://proxy.test/v1?api_key=REDACTED&model=x"
    );
  });

  it("raises ProviderError on HTTP 200 error payloads and emits a single done chunk in OpenAI stream", async () => {
    const errorProvider = new OpenAICompatibleProvider({
      protocol: "openai",
      baseUrl: "https://api.example.com/v1",
      model: "gpt-4o",
      fetch: async () =>
        new Response(JSON.stringify({ error: { message: "overloaded", code: 503 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    await expect(errorProvider.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(
      /overloaded/
    );

    const sseBody = [
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    const streamProvider = new OpenAICompatibleProvider({
      protocol: "openai",
      baseUrl: "https://api.example.com/v1",
      model: "gpt-4o",
      fetch: async () =>
        new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    });
    const chunks = [];
    for await (const c of await streamProvider.chatStream({
      messages: [{ role: "user", content: "hi" }],
    })) {
      chunks.push(c);
    }
    const doneChunks = chunks.filter((c) => c.done);
    expect(doneChunks).toHaveLength(1);
    expect(doneChunks[0].stopReason).toBe("stop");
    expect(doneChunks[0].usage?.totalTokens).toBe(5);
  });

  it("isolates LoadBalancedProvider session pins by userId", () => {
    const lb = new LoadBalancedProvider({
      protocol: "openai",
      model: "gpt-4o",
      targets: [
        { baseUrl: "https://n1.test/v1", apiKey: "k1" },
        { baseUrl: "https://n2.test/v1", apiKey: "k2" },
      ],
    });
    lb.pinSession("shared-sess-id", 0, "user-a");
    lb.pinSession("shared-sess-id", 1, "user-b");
    expect(lb.getPinnedTargetIndex("shared-sess-id", "user-a")).toBe(0);
    expect(lb.getPinnedTargetIndex("shared-sess-id", "user-b")).toBe(1);
    lb.unpinSession("shared-sess-id", "user-a");
    expect(lb.getPinnedTargetIndex("shared-sess-id", "user-a")).toBeUndefined();
    expect(lb.getPinnedTargetIndex("shared-sess-id", "user-b")).toBe(1);
  });

  it("closes cancelled spans cleanly with requestId and drops user_id metric label in OTel hooks", () => {
    const ended: Array<{ attrs: Record<string, unknown> }> = [];
    const metricCalls: Array<Record<string, unknown> | undefined> = [];
    const tracer = {
      startSpan: () => {
        const attrs: Record<string, unknown> = {};
        return {
          setAttribute: (k: string, v: unknown) => {
            attrs[k] = v;
          },
          setStatus: () => {},
          recordException: () => {},
          end: () => ended.push({ attrs }),
        };
      },
    };
    const meter = {
      createCounter: () => ({
        add: (_val: number, attrs?: Record<string, unknown>) => metricCalls.push(attrs),
      }),
      createHistogram: () => ({ record: () => {} }),
    };

    const hooks = createOTelHooks({ tracer, meter });
    hooks.onRequestStart?.({
      requestId: "req-1",
      userId: "u1",
      sessionId: "s1",
      protocol: "openai",
      streaming: true,
      messageCount: 1,
    });
    hooks.onRequestCancel?.({
      requestId: "req-1",
      userId: "u1",
      sessionId: "s1",
      protocol: "openai",
      streaming: true,
      durationMs: 12,
      error: new DOMException("Aborted", "AbortError"),
    });
    expect(ended).toHaveLength(1);
    expect(ended[0].attrs["ai_session.canceled"]).toBe(true);

    hooks.onCompact?.({ userId: "u-high-card", sessionId: "s1", compactedMessages: 5, totalMessages: 10, summaryLength: 100 });
    expect(metricCalls.at(-1)).toBeUndefined();
  });

  it("clears ai_session_messages on SQLiteStorage.clear() and enforces uniform CAS on deleted rows", async () => {
    const mem = new MemoryStorage();
    await expect(
      mem.compareAndSwapSession(
        { userId: "u1", sessionId: "deleted", messages: [], version: 2, createdAt: 1, updatedAt: 1 },
        1
      )
    ).rejects.toThrow(ConflictError);

    const db = new SQLiteStorage({ dbPath: ":memory:" });
    try {
      await db.saveSession({
        userId: "u1",
        sessionId: "s1",
        messages: [{ id: "m1", role: "user", content: "old secret", createdAt: 1 }],
        version: 1,
        createdAt: 1,
        updatedAt: 1,
      });
      await db.clear();
      expect(db.getMessageRowCount("u1", "s1")).toBe(0);

      await db.saveSession({
        userId: "u1",
        sessionId: "s1",
        messages: [{ id: "m2", role: "user", content: "fresh", createdAt: 2 }],
        version: 1,
        createdAt: 2,
        updatedAt: 2,
      });
      const reloaded = await db.loadSession("u1", "s1");
      expect(reloaded?.messages.map((m) => m.content)).toEqual(["fresh"]);

      await expect(
        db.compareAndSwapSession(
          { userId: "u1", sessionId: "missing", messages: [], version: 3, createdAt: 1, updatedAt: 1 },
          2
        )
      ).rejects.toThrow(ConflictError);
    } finally {
      db.close();
    }
  });

  it("prevents deleted-session resurrection across sibling handles, enforces noCache on chatJson, and supports array JSON", async () => {
    const storage = new MemoryStorage();
    const cache = new ResponseCache();
    let providerCalls = 0;
    const rawProvider: IProvider = {
      protocol: "openai",
      chat: async (req) => {
        providerCalls++;
        expect(req.customOptions?.noCache).toBe(true);
        return { role: "assistant", content: "[1, 2, 3]" };
      },
      chatStream: async () => (async function* () {})(),
    };
    const client = new AIClient({
      provider: rawProvider,
      storage,
      cache,
    });

    const handleA = client.session({ userId: "u1", sessionId: "s1" });
    const handleB = client.session({ userId: "u1", sessionId: "s1" });

    const jsonRes = await handleA.chatJson<number[]>("Return array");
    expect(jsonRes.data).toEqual([1, 2, 3]);
    expect(providerCalls).toBe(1);

    // Delete via handleA; handleB must reload and NOT resurrect old history
    await handleA.delete();
    await handleB.chatJson<number[]>("Fresh turn");
    expect(await handleB.getHistory()).toHaveLength(2);
    expect(providerCalls).toBe(2);
  });

  it("enforces tag whitelist isolation and safe deleteTagDocument([]) in Knowledge stores", () => {
    const publicTag = { scope: "org:acme", tag: "public", canonical: "org:acme:public" };
    const secretTag = { scope: "org:acme", tag: "secret", canonical: "org:acme:secret" };

    const inMem = new InMemoryKnowledgeStore();
    inMem.upsertTagDocument({
      scope: "org:acme",
      docId: "handbook.md",
      title: "Handbook",
      contentHash: "h_doc_1",
      tokens: 5,
      tags: ["public", "secret"],
      chunks: [{ content: "shared body", heading: "Handbook", tokens: 5 }],
    });
    const docs = inMem.listTagDocuments([publicTag]);
    expect(docs).toHaveLength(1);
    expect(docs[0].tags).toEqual(["org:acme:public"]);
    expect(inMem.deleteTagDocument("org:acme", "handbook.md", [])).toBe(false);
    expect(inMem.listTagDocuments([publicTag])).toHaveLength(1);

    const sqliteKb = new SQLiteKnowledgeStore({ dbPath: ":memory:" });
    try {
      sqliteKb.upsertTagDocument({
        scope: "org:acme",
        docId: "handbook.md",
        title: "Handbook",
        contentHash: "h_doc_1",
        tokens: 5,
        tags: ["public", "secret"],
        chunks: [{ content: "shared body", heading: "Handbook", tokens: 5 }],
      });
      const sqlDocs = sqliteKb.listTagDocuments([publicTag]);
      expect(sqlDocs[0].tags).toEqual(["org:acme:public"]);
      expect(sqliteKb.deleteTagDocument("org:acme", "handbook.md", [])).toBe(false);
      expect(sqliteKb.listTagDocuments([secretTag])).toHaveLength(1);

      // Cross-tag overwrite attempt must fail instead of stripping secret tag
      expect(() =>
        sqliteKb.upsertTagDocument({
          scope: "org:acme",
          docId: "handbook.md",
          title: "Hijack",
          contentHash: "h_doc_2",
          tokens: 1,
          tags: ["public"],
          chunks: [],
        })
      ).toThrow();
    } finally {
      sqliteKb.close();
    }
  });

  it("bounds MemoryStreamFilter captureBuffer and enforces CommonMark fences", () => {
    const filter = new MemoryStreamFilter({ maxCaptureChars: 32 });
    const out1 = filter.push("<<<AI_MEMORY>>>" + "x".repeat(200) + "<<<END_AI_MEMORY>>>after");
    expect(out1).toBe("after");
    expect(filter.finish().result.truncated).toBe(true);

    const fenceFilter = new MemoryStreamFilter();
    const out2 = fenceFilter.push('```inline``` <<<AI_MEMORY>>>{"memories":[]}<<<END_AI_MEMORY>>>ok');
    expect(out2).toBe("```inline``` ok");
    expect(fenceFilter.finish().result.capturedJson).toBe('{"memories":[]}');
  });

  it("validates imported memories by default and tracks cross-tenant FTS starvation fix", async () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    try {
      const manager = new MemoryManager(store);
      const imported = await manager.import(
        JSON.stringify([
          {
            scope: "shared:global",
            tags: ["sop"],
            summary: "unauthorized shared memory",
          },
        ])
      );
      expect(imported).toBe(0);
      expect(await manager.list({ scope: "shared:global" })).toHaveLength(0);

      // Seed 300 distracting memories in tenant A matching "latency"
      for (let i = 0; i < 300; i++) {
        store.save({
          scope: "user:noisy",
          tags: ["general"],
          summary: `Latency latency latency note ${i}`,
          keywords: ["latency"],
          contentHash: `noisy_${i}`,
          tokens: 10,
        });
      }
      // Seed 1 memory in tenant B
      store.save({
        scope: "user:quiet",
        tags: ["general"],
        summary: "Our API latency target is 50ms",
        keywords: ["latency", "target"],
        contentHash: "quiet_1",
        tokens: 10,
      });

      const hits = store.queryByFTS({
        scope: "user:quiet",
        tags: ["general"],
        query: "latency",
        limit: 10,
      });
      expect(hits).toHaveLength(1);
      expect(hits[0].memory.summary).toContain("50ms");
    } finally {
      store.close();
    }
  });

  it("filters unauthorized vectorSearch hits in KnowledgeService and wraps buildContext safely", async () => {
    const store = new InMemoryKnowledgeStore();
    const kb = new KnowledgeService(store);
    kb.kb.upsert({ kbId: "allowed", docId: "a.md", content: "Allowed doc" });
    kb.kb.upsert({ kbId: "secret", docId: "s.md", content: "Secret doc" });

    const hits = await kb.search({
      query: "doc",
      kbs: ["allowed"],
      vectorSearch: async () => [
        {
          id: "c_secret",
          pool: "kb",
          sourceId: "secret",
          docId: "s.md",
          heading: "Secret",
          content: "Secret doc",
          tokens: 5,
          score: 0.99,
        },
      ],
    });
    expect(hits.every((c) => c.sourceId === "allowed")).toBe(true);

    const ctx = await kb.buildContext({ query: "Allowed", kbs: ["allowed"] });
    expect(ctx.systemPrompt).toContain("<retrieved_knowledge_context>");
  });
});
