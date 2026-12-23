import { describe, it, expect } from "vitest";
import { InMemoryKnowledgeStore } from "../../src/storage/knowledge-store-inmemory.js";
import { SQLiteKnowledgeStore } from "../../src/storage/sqlite-knowledge-store.js";
import { SQLiteStorage } from "../../src/storage/sqlite-storage.js";
import type { IKnowledgeStore } from "../../src/storage/knowledge-store-interface.js";

function runContractTests(name: string, factory: () => { store: IKnowledgeStore; cleanup: () => void }) {
  describe(`IKnowledgeStore contract (${name})`, () => {
    it("physically isolates kb pool and tag pool during search, listing, and deletion", () => {
      const { store, cleanup } = factory();
      try {
        store.upsertKbSource({
          id: "product",
          title: "Product Docs",
          description: "Public product reference",
          mode: "rag",
        });
        store.upsertKbDocument({
          kbId: "product",
          docId: "refund.md",
          contentHash: "h1",
          tokens: 15,
          chunks: [
            {
              heading: "Refund Policy",
              content: "Full refund within 7 days for standard plans.",
              tokens: 15,
            },
          ],
        });

        store.upsertTagSource({
          scope: "user:alice",
          tag: "notes",
          title: "Alice Notes",
          description: "Private notes",
          mode: "rag",
        });
        store.upsertTagDocument({
          scope: "user:alice",
          tags: ["notes"],
          docId: "secret.md",
          contentHash: "h2",
          tokens: 12,
          chunks: [
            {
              heading: "Private Refund Deal",
              content: "VIP secret refund token ALPHA-999 valid for 30 days.",
              tokens: 12,
            },
          ],
        });

        store.upsertTagDocument({
          scope: "user:bob",
          tags: ["notes"],
          docId: "bob.md",
          contentHash: "h3",
          tokens: 10,
          chunks: [
            {
              heading: "Bob Refund",
              content: "Bob private refund note BETA-777.",
              tokens: 10,
            },
          ],
        });

        // Searching kb pool must NEVER return tag pool chunks
        const kbHits = store.searchKbChunks({ kbIds: ["product"], query: "refund", limit: 10 });
        expect(kbHits).toHaveLength(1);
        expect(kbHits[0].pool).toBe("kb");
        expect(kbHits[0].content).toContain("standard plans");
        expect(kbHits[0].content).not.toContain("ALPHA-999");

        // Searching alice's tag pool must NEVER return kb or bob's chunks
        const aliceHits = store.searchTagChunks({
          tags: [{ scope: "user:alice", tag: "notes" }],
          query: "refund",
          limit: 10,
        });
        expect(aliceHits).toHaveLength(1);
        expect(aliceHits[0].pool).toBe("tag");
        expect(aliceHits[0].content).toContain("ALPHA-999");
        expect(aliceHits[0].content).not.toContain("BETA-777");
        expect(aliceHits[0].content).not.toContain("standard plans");

        // Deleting tag source does not affect kb pool or other users
        expect(store.deleteTagSource("user:alice", "notes")).toBe(true);
        expect(
          store.searchTagChunks({ tags: [{ scope: "user:alice", tag: "notes" }], query: "refund", limit: 5 })
        ).toEqual([]);
        expect(store.getKbSource("product")?.chunkCount).toBe(1);
        expect(
          store.searchTagChunks({ tags: [{ scope: "user:bob", tag: "notes" }], query: "refund", limit: 5 })
        ).toHaveLength(1);

        // Deleting kb does not affect bob's tag pool
        expect(store.deleteKb("product")).toBe(true);
        expect(store.getKbSource("product")).toBeNull();
        expect(
          store.searchTagChunks({ tags: [{ scope: "user:bob", tag: "notes" }], query: "BETA-777", limit: 5 })
        ).toHaveLength(1);
      } finally {
        cleanup();
      }
    });

    it("supports multi-tag documents and partial tag removal", () => {
      const { store, cleanup } = factory();
      try {
        store.upsertTagDocument({
          scope: "org:acme",
          tags: ["sop", "onboarding"],
          docId: "guide.md",
          contentHash: "h1",
          tokens: 10,
          chunks: [{ heading: "Guide", content: "Welcome to ACME engineering handbook.", tokens: 10 }],
        });

        expect(
          store.searchTagChunks({ tags: [{ scope: "org:acme", tag: "sop" }], query: "ACME", limit: 5 })
        ).toHaveLength(1);
        expect(
          store.searchTagChunks({
            tags: [{ scope: "org:acme", tag: "onboarding" }],
            query: "ACME",
            limit: 5,
          })
        ).toHaveLength(1);

        // Remove only "sop" tag; doc stays accessible under "onboarding"
        expect(store.deleteTagDocument("org:acme", "guide.md", ["sop"])).toBe(true);
        expect(
          store.searchTagChunks({ tags: [{ scope: "org:acme", tag: "sop" }], query: "ACME", limit: 5 })
        ).toEqual([]);
        expect(
          store.searchTagChunks({
            tags: [{ scope: "org:acme", tag: "onboarding" }],
            query: "ACME",
            limit: 5,
          })
        ).toHaveLength(1);
      } finally {
        cleanup();
      }
    });

    it("handles CJK queries without spaces and punctuation-only queries safely", () => {
      const { store, cleanup } = factory();
      try {
        store.upsertKbDocument({
          kbId: "faq",
          docId: "vip.md",
          contentHash: "h1",
          tokens: 20,
          chunks: [
            {
              heading: "faq.md > 售后退款政策",
              content: "针对所有VIP客户的退款与订单取消流程在此进行说明与指引。",
              tokens: 20,
            },
          ],
        });

        const hits = store.searchKbChunks({ kbIds: ["faq"], query: "VIP客户退款政策是什么", limit: 5 });
        expect(hits.length).toBeGreaterThanOrEqual(1);
        expect(hits[0].content).toContain("VIP客户的退款");

        expect(store.searchKbChunks({ kbIds: ["faq"], query: "'''***", limit: 5 })).toEqual([]);
        expect(
          store.searchKbChunks({ kbIds: ["faq"], query: "'''***", limit: 5, fallbackOnNoMatch: true })
        ).toHaveLength(1);
      } finally {
        cleanup();
      }
    });
  });
}

runContractTests("InMemoryKnowledgeStore", () => {
  const store = new InMemoryKnowledgeStore();
  return { store, cleanup: () => store.close() };
});

runContractTests("SQLiteKnowledgeStore", () => {
  const store = new SQLiteKnowledgeStore({ dbPath: ":memory:" });
  return { store, cleanup: () => store.close() };
});

describe("SQLiteKnowledgeStore specifics", () => {
  it("uses FTS5 bm25 ranking, sanitizes operators, avoids duplicate heading Cartesian products, and records migration", () => {
    const sessionStorage = new SQLiteStorage({ dbPath: ":memory:" });
    const store = new SQLiteKnowledgeStore({ db: sessionStorage.getRawDatabase(), ownsConnection: false });

    const migrations = sessionStorage
      .getRawDatabase()
      .prepare("SELECT component, version FROM ai_schema_migrations ORDER BY component")
      .all() as Array<{ component: string; version: number }>;

    expect(migrations).toEqual([
      { component: "knowledge_storage", version: 1 },
      { component: "session_storage", version: 2 },
    ]);

    const stats = store.getStats();
    expect(stats.kb.hasFTS5).toBe(true);
    expect(stats.tag.hasFTS5).toBe(true);

    store.upsertKbDocument({
      kbId: "policies",
      docId: "ranking.md",
      contentHash: "h1",
      tokens: 25,
      chunks: [
        { heading: "General", content: "This mentions refund once.", tokens: 10 },
        { heading: "Refund Policy", content: "Refund refund refund rules: full refund within 7 days.", tokens: 15 },
      ],
    });

    const ranked = store.searchKbChunks({ kbIds: ["policies"], query: 'refund OR NOT "bad*"', limit: 5 });
    expect(ranked.length).toBeGreaterThanOrEqual(1);
    expect(ranked[0].heading).toContain("Refund Policy");

    // Duplicate headings must not produce Cartesian duplication
    store.upsertKbDocument({
      kbId: "dup",
      docId: "doc.md",
      contentHash: "h2",
      tokens: 20,
      chunks: [
        { heading: "doc.md > Overview", content: "Introduction text keyword", tokens: 10 },
        { heading: "doc.md > Overview", content: "Different section same heading keyword", tokens: 10 },
      ],
    });
    const dupHits = store.searchKbChunks({ kbIds: ["dup"], query: "keyword", limit: 10 });
    expect(dupHits).toHaveLength(2);
    expect(dupHits[0].id).not.toBe(dupHits[1].id);

    store.close();
    sessionStorage.close();
  });
});
