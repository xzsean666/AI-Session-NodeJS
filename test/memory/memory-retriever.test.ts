import { describe, it, expect, vi } from "vitest";
import { SQLiteMemoryStorage } from "../../src/storage/sqlite-memory-store.js";
import { MemoryRetriever, computeDecayFactor } from "../../src/memory/memory-retriever.js";
import { parseScopedTag } from "../../src/memory/tag-utils.js";

describe("MemoryRetriever", () => {
  it("applies kind-tiered Ebbinghaus decay and keeps pinned memories at 1.0", () => {
    const now = Date.now();
    const day = 86_400_000;

    const freshEpisode = computeDecayFactor(
      { kind: "episode", pinned: false, createdAt: now, updatedAt: now },
      { now }
    );
    const oldEpisode = computeDecayFactor(
      { kind: "episode", pinned: false, createdAt: now - 30 * day, updatedAt: now - 30 * day },
      { now }
    );
    const oldPref = computeDecayFactor(
      { kind: "preference", pinned: false, createdAt: now - 30 * day, updatedAt: now - 30 * day },
      { now }
    );
    const pinnedOld = computeDecayFactor(
      { kind: "episode", pinned: true, createdAt: now - 365 * day, updatedAt: now - 365 * day },
      { now }
    );

    expect(freshEpisode).toBeCloseTo(1.0);
    expect(oldEpisode).toBeLessThan(oldPref);
    expect(oldEpisode).toBeGreaterThanOrEqual(0.3);
    expect(pinnedOld).toBe(1.0);
  });

  it("retrieves Chinese 2-char words and exact error codes, suppresses noise, and caps tokens/topK", async () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const retriever = new MemoryRetriever(store);
    const readTags = [parseScopedTag("support", "u1")];
    const now = Date.now();

    store.save({
      scope: "user:u1",
      tags: ["support"],
      summary: "遇到 ERR_SQLITE_BUSY 报错时，需要等待退避后重试 3 次。",
      kind: "rule",
      importance: 0.9,
      contentHash: "h1",
      tokens: 25,
      keywords: ["报错", "err_sqlite_busy", "重试"],
      createdAt: now,
    });

    store.save({
      scope: "user:u1",
      tags: ["support"],
      summary: "用户偏好暗黑模式主题和紧凑布局。",
      kind: "preference",
      importance: 0.85,
      contentHash: "h2",
      tokens: 18,
      keywords: ["暗黑", "主题", "布局"],
      createdAt: now,
    });

    // Greeting noise triggers 0 memories
    const noise = await retriever.retrieve({
      query: "你好谢谢",
      readTags,
      now,
    });
    expect(noise.memories).toHaveLength(0);
    expect(noise.formattedContext).toBe("");

    // Exact technical identifier + 2-char Chinese word
    const hit = await retriever.retrieve({
      query: "报错 ERR_SQLITE_BUSY 怎么处理",
      readTags,
      now,
    });
    expect(hit.memories.length).toBeGreaterThanOrEqual(1);
    expect(hit.memories[0].memory.summary).toContain("ERR_SQLITE_BUSY");
    expect(hit.formattedContext).toContain("<retrieved_memory_context>");
    expect(hit.formattedContext).toContain("</retrieved_memory_context>");

    // Hard caps (topK & maxMemoryTokens)
    for (let i = 0; i < 15; i++) {
      store.save({
        scope: "user:u1",
        tags: ["support"],
        summary: `退款规则第 ${i} 条：${"说明".repeat(30)}`,
        kind: "fact",
        importance: 0.8,
        contentHash: `refund_${i}`,
        tokens: 80,
        keywords: ["退款", `rule_${i}`],
        createdAt: now - i * 1000,
      });
    }

    const capped = await retriever.retrieve({
      query: "退款",
      readTags,
      options: { topK: 20, maxTopK: 10, maxMemoryTokens: 220 },
      now,
    });
    expect(capped.memories.length).toBeLessThanOrEqual(10);
    expect(capped.estimatedTokens).toBeLessThanOrEqual(220);

    store.close();
  });

  it("downweights high-frequency common keywords via IDF", async () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const retriever = new MemoryRetriever(store);
    const readTags = [parseScopedTag("project", "u1")];
    const now = Date.now();

    for (let i = 0; i < 5; i++) {
      store.save({
        scope: "user:u1",
        tags: ["project"],
        summary: `Item ${i} about general note.`,
        kind: "fact",
        importance: 0.5,
        contentHash: `idf_${i}`,
        tokens: 8,
        keywords: ["general", `unique${i}`],
        createdAt: now,
      });
    }

    // Query ONLY the overly common keyword (>40% frequency)
    const commonOnly = await retriever.retrieve({
      query: "general",
      readTags,
      now,
    });
    expect(commonOnly.memories).toHaveLength(0);

    // Query a specific rare keyword -> hits accurately
    const rareHit = await retriever.retrieve({
      query: "unique3",
      readTags,
      now,
    });
    expect(rareHit.memories).toHaveLength(1);
    expect(rareHit.memories[0].memory.summary).toContain("Item 3");

    store.close();
  });

  it("handles expandQuery, expiresAt, lookbackDays, topK=0, oversized items, vectorSearch, reranker, and failing hooks", async () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const onMemoryError = vi.fn();
    const onMemoryRetrieved = vi.fn(() => {
      throw new Error("hook error must fail open");
    });
    const retriever = new MemoryRetriever(store, {}, { onMemoryError, onMemoryRetrieved });
    const readTags = [parseScopedTag("ops", "u1")];
    const otherTag = [parseScopedTag("ops", "u2")];
    const now = Date.now();
    const day = 86_400_000;

    // expandQuery behavior
    expect(retriever.expandQuery("上次多少钱？", "部署 Redis Cluster 的月费用")).toContain("redis");
    expect(retriever.expandQuery("What about it?", "PostgreSQL backup schedule")).toContain("postgresql");
    const longQuery = "Tell me everything about our Kubernetes autoscaling policy in Tokyo";
    expect(retriever.expandQuery(longQuery, "unrelated previous topic")).toBe(longQuery);
    expect(retriever.expandQuery("short")).toBe("short");

    // topK: 0 or empty readTags short-circuits
    expect((await retriever.retrieve({ query: "redis", readTags, options: { topK: 0 }, now })).memories).toEqual([]);
    expect((await retriever.retrieve({ query: "redis", readTags: [], now })).memories).toEqual([]);

    // Save expired, valid old, valid fresh, oversized, and cross-tenant records
    store.save({
      scope: "user:u1",
      tags: ["ops"],
      summary: "Expired sentinel token alpha.",
      importance: 0.9,
      contentHash: "exp_1",
      tokens: 10,
      keywords: ["sentinel", "alpha"],
      expiresAt: now - 1000,
      createdAt: now,
    });
    const oldValid = store.save({
      scope: "user:u1",
      tags: ["ops"],
      summary: "Old sentinel token alpha from 40 days ago.",
      importance: 0.9,
      contentHash: "old_1",
      tokens: 10,
      keywords: ["sentinel", "alpha"],
      createdAt: now - 40 * day,
      updatedAt: now - 40 * day,
    });
    const freshValid = store.save({
      scope: "user:u1",
      tags: ["ops"],
      summary: "Fresh sentinel token alpha configured.",
      importance: 0.9,
      contentHash: "fresh_1",
      tokens: 10,
      keywords: ["sentinel", "alpha"],
      createdAt: now,
      updatedAt: now,
    });
    const otherUser = store.save({
      scope: "user:u2",
      tags: ["ops"],
      summary: "User 2 secret sentinel token alpha.",
      importance: 1.0,
      contentHash: "u2_1",
      tokens: 10,
      keywords: ["sentinel", "alpha"],
      createdAt: now,
    });

    // Add unrelated filler records so IDF does not suppress the sentinel test terms
    for (let i = 0; i < 6; i++) {
      store.save({
        scope: "user:u1",
        tags: ["ops"],
        summary: `Unrelated filler entry ${i} about billing reports.`,
        importance: 0.4,
        contentHash: `filler_${i}`,
        tokens: 8,
        keywords: ["billing", `filler${i}`],
        createdAt: now,
      });
    }

    // Expired excluded; lookbackDays excludes 40-day-old record
    const recent = await retriever.retrieve({
      query: "sentinel alpha",
      readTags,
      options: { lookbackDays: 7 },
      now,
      recordHits: true,
    });
    expect(recent.memories.map((m) => m.memory.id)).toEqual([freshValid.id]);
    expect(onMemoryRetrieved).toHaveBeenCalled();

    // Custom halfLifeDays + floor
    expect(
      computeDecayFactor(
        { kind: "fact", pinned: false, createdAt: now - 100 * day, updatedAt: now - 100 * day },
        { now, floor: 0.4, halfLifeDays: { fact: 5 } }
      )
    ).toBeCloseTo(0.4, 2);

    // Oversized first item skipped while smaller second item still fits
    const big = store.save({
      scope: "user:u1",
      tags: ["ops"],
      summary: "BudgetTest " + "X".repeat(800),
      importance: 1.0,
      contentHash: "big_1",
      tokens: 220,
      keywords: ["budgettest"],
      createdAt: now,
    });
    const small = store.save({
      scope: "user:u1",
      tags: ["ops"],
      summary: "BudgetTest compact rule.",
      importance: 0.6,
      contentHash: "small_1",
      tokens: 10,
      keywords: ["budgettest"],
      createdAt: now - 1000,
    });
    const budgeted = await retriever.retrieve({
      query: "budgettest",
      readTags,
      options: { maxMemoryTokens: 120 },
      now,
    });
    expect(budgeted.memories.map((m) => m.memory.id)).toEqual([small.id]);
    expect(budgeted.memories.some((m) => m.memory.id === big.id)).toBe(false);

    // vectorSearch fuses in-scope hit and strictly rejects cross-tenant memory IDs
    const vecHit = await retriever.retrieve({
      query: "semantic lookup",
      readTags,
      options: {
        minScore: 0.1,
        vectorSearch: async () => [
          { memoryId: otherUser.id, score: 0.99 },
          { memoryId: oldValid.id, score: 0.9 },
        ],
      },
      now,
    });
    expect(vecHit.memories.map((m) => m.memory.id)).toEqual([oldValid.id]);
    expect(vecHit.memories[0].matchedBy).toContain("vector");

    // Failing vectorSearch + failing reranker fail open without throwing
    const resilient = await retriever.retrieve({
      query: "sentinel alpha",
      readTags,
      options: {
        vectorSearch: async () => {
          throw new Error("vec down");
        },
        reranker: async () => {
          throw new Error("rerank down");
        },
      },
      now,
    });
    expect(resilient.memories.length).toBeGreaterThanOrEqual(1);
    expect(onMemoryError.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Cross-tenant read tag isolation check
    const u2Only = await retriever.retrieve({
      query: "sentinel alpha",
      readTags: otherTag,
      now,
    });
    expect(u2Only.memories.map((m) => m.memory.id)).toEqual([otherUser.id]);

    // Reranker reordering works when healthy
    const reordered = await retriever.retrieve({
      query: "sentinel alpha",
      readTags,
      options: {
        reranker: async (_q, list) => [...list].reverse(),
      },
      now,
    });
    expect(reordered.memories[0].memory.id).toBe(oldValid.id);

    // Japanese anaphoric expansion + reply-language notice + symmetric transformQuery
    expect(retriever.expandQuery("それはいくらですか？", "Redis Cluster 月額料金")).toContain("redis");

    store.save({
      scope: "user:u1",
      tags: ["ops"],
      summary: "User prefers dark mode and compact tables.",
      importance: 0.9,
      contentHash: "dark_mode_en",
      tokens: 12,
      keywords: ["dark", "mode", "compact", "tables"],
      createdAt: now,
    });
    const xlingHit = await retriever.retrieve({
      query: "ダークモード設定",
      readTags,
      options: {
        transformQuery: async (q) => (q.includes("ダークモード") ? "dark mode" : q),
      },
      now,
    });
    expect(xlingHit.memories.some((m) => m.memory.summary.includes("dark mode"))).toBe(true);
    expect(xlingHit.formattedContext).toContain("Respond in the user's current language");

    // Failing transformQuery fails open and reports error hook
    const errCountBefore = onMemoryError.mock.calls.length;
    const xlingFallback = await retriever.retrieve({
      query: "dark mode",
      readTags,
      options: {
        transformQuery: async () => {
          throw new Error("expander offline");
        },
      },
      now,
    });
    expect(xlingFallback.memories.some((m) => m.memory.summary.includes("dark mode"))).toBe(true);
    expect(onMemoryError.mock.calls.length).toBeGreaterThan(errCountBefore);

    // Cross-scope duplicate summary deduplication: identical fact in shared + user scope injected ONLY ONCE
    store.save({
      scope: "shared",
      tags: ["rules"],
      summary: "All production releases require approval code REL-99.",
      importance: 0.9,
      contentHash: "shared_rel99",
      tokens: 12,
      keywords: ["production", "releases", "rel-99"],
      createdAt: now,
    });
    store.save({
      scope: "user:u1",
      tags: ["ops"],
      summary: "  all production releases require approval code REL-99. ",
      importance: 0.8,
      contentHash: "user_rel99",
      tokens: 12,
      keywords: ["production", "releases", "rel-99"],
      createdAt: now,
    });
    const dedupMem = await retriever.retrieve({
      query: "REL-99 production release",
      readTags: [parseScopedTag("shared:rules", "u1"), parseScopedTag("ops", "u1")],
      now,
    });
    const relHits = dedupMem.memories.filter((m) => m.memory.summary.toLowerCase().includes("rel-99"));
    expect(relHits).toHaveLength(1);

    // transformQuery receives the raw query (not history-expanded text) so shared LRU caches hit 100%
    const seenTransformInputs: string[] = [];
    await retriever.retrieve({
      query: "それは？",
      previousUserText: "Redis Cluster の月額料金",
      readTags,
      options: {
        transformQuery: (q) => {
          seenTransformInputs.push(q);
          return q;
        },
      },
      now,
    });
    expect(seenTransformInputs).toEqual(["それは？"]);

    store.close();
  });

  it("supports opt-in alwaysIncludeKinds to surface durable preferences with zero lexical overlap", async () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const retriever = new MemoryRetriever(store, {
      topK: 2,
      maxMemoryTokens: 600,
      alwaysIncludeKinds: ["preference", "rule"],
      alwaysIncludeLimit: 2,
    });
    const readTags = [parseScopedTag("default", "u1")];
    const now = Date.now();

    store.save({
      scope: "user:u1",
      tags: ["default"],
      kind: "preference",
      summary: "User prefers window seating and no cilantro.",
      importance: 0.9,
      contentHash: "pref_1",
      tokens: 12,
      keywords: ["cilantro", "window"],
      createdAt: now - 10_000,
    });
    store.save({
      scope: "user:u1",
      tags: ["default"],
      kind: "episode",
      summary: "Checked weather in Osaka yesterday.",
      importance: 0.5,
      contentHash: "ep_1",
      tokens: 10,
      keywords: ["weather", "osaka"],
      createdAt: now - 1_000,
    });

    // Zero lexical overlap query still surfaces durable preference
    const hit = await retriever.retrieve({
      query: "Draft a brief reservation note for tomorrow evening",
      readTags,
      now,
    });
    expect(hit.memories.some((m) => m.memory.id && m.memory.summary.includes("cilantro"))).toBe(true);

    // Pure greeting / stopword-only query still injects nothing
    const greeting = await retriever.retrieve({
      query: "你好",
      readTags,
      now,
    });
    expect(greeting.memories).toHaveLength(0);

    store.close();
  });
});
