import { describe, it, expect } from "vitest";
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
});
