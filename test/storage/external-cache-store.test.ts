import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { InMemoryExternalCacheStore } from "../../src/storage/external-cache-store-inmemory.js";
import {
  SQLiteExternalCacheStore,
  EXTERNAL_CACHE_SCHEMA_VERSION,
} from "../../src/storage/sqlite-external-cache-store.js";
import { SQLiteStorage } from "../../src/storage/sqlite-storage.js";
import { SQLiteKnowledgeStore } from "../../src/storage/sqlite-knowledge-store.js";
import { DEFAULT_EXTERNAL_CACHE_TTL_MS } from "../../src/types/external-cache.js";
import type { IExternalCacheStore } from "../../src/storage/external-cache-store-interface.js";

function runSharedStoreSuite(name: string, createStore: () => IExternalCacheStore) {
  describe(`ExternalCacheStore (${name})`, () => {
    let store: IExternalCacheStore;

    beforeEach(() => {
      store = createStore();
      store.init();
    });

    afterEach(() => {
      store.close();
    });

    it("enforces fresh / stale / expired transitions on exact cacheKey lookup", () => {
      const t0 = 1_700_000_000_000;
      const entry = store.upsert({
        sourceKind: "tool",
        sourceName: "get_docs",
        cacheKey: "tool:get_docs:abc",
        normalizedQuery: "get_docs react hooks",
        topic: "React Hooks",
        summary: "useState and useEffect basics",
        rawResult: JSON.stringify({ doc: "useState and useEffect basics" }),
        volatility: "short",
        fetchedAt: t0,
        softExpiresAt: t0 + 10_000,
        hardExpiresAt: t0 + 30_000,
        contentHash: "h1",
      });

      expect(entry.hitCount).toBe(0);

      const fresh = store.getByCacheKey("tool:get_docs:abc", { now: t0 + 5_000 });
      expect(fresh?.freshness).toBe("fresh");
      expect(fresh?.entry.hitCount).toBe(1);

      const stale = store.getByCacheKey("tool:get_docs:abc", { now: t0 + 15_000 });
      expect(stale?.freshness).toBe("stale");
      expect(stale?.entry.hitCount).toBe(2);

      const expired = store.getByCacheKey("tool:get_docs:abc", { now: t0 + 35_000 });
      expect(expired).toBeNull();
    });

    it("merges and overwrites web_search entries by normalizedQuery, topic, or high URL overlap", () => {
      const t0 = 1_700_000_000_000;
      const first = store.upsert({
        sourceKind: "web_search",
        sourceName: "web_search",
        normalizedQuery: "nextjs 15 caching",
        topic: "Next.js 15 Caching",
        summary: "Old summary about Next.js 15 caching defaults.",
        sources: [
          { url: "https://nextjs.org/docs/caching?utm_source=test", title: "Next.js Docs" },
          { url: "https://example.com/guide", title: "Guide" },
        ],
        volatility: "medium",
        fetchedAt: t0,
        softExpiresAt: t0 + DEFAULT_EXTERNAL_CACHE_TTL_MS.medium.softMs,
        hardExpiresAt: t0 + DEFAULT_EXTERNAL_CACHE_TTL_MS.medium.hardMs,
        contentHash: "old",
      });

      // Different query phrasing, high source URL overlap (>= 0.5 Jaccard)
      const second = store.upsert({
        sourceKind: "web_search",
        sourceName: "web_search",
        normalizedQuery: "how does fetch caching work in nextjs 15",
        topic: "Next.js Fetch Caching Updated",
        summary: "Updated summary: fetch is uncached by default in Next.js 15.",
        sources: [{ url: "https://nextjs.org/docs/caching/" }],
        volatility: "medium",
        fetchedAt: t0 + 1000,
        softExpiresAt: t0 + 1000 + DEFAULT_EXTERNAL_CACHE_TTL_MS.medium.softMs,
        hardExpiresAt: t0 + 1000 + DEFAULT_EXTERNAL_CACHE_TTL_MS.medium.hardMs,
        contentHash: "new",
      });

      expect(second.id).toBe(first.id);
      expect(second.summary).toContain("Updated summary");
      expect(second.aliases).toContain("nextjs 15 caching");
      expect(store.getStats(t0 + 2000).entries).toBe(1);
    });

    it("ranks fresh entries ahead of stale and skips expired/non-RAG entries in search", () => {
      const t0 = 1_700_000_000_000;
      store.upsert({
        sourceKind: "web_search",
        sourceName: "web_search",
        normalizedQuery: "node 22 lts schedule",
        summary: "Node.js 22 enters LTS in October 2024.",
        volatility: "evergreen",
        fetchedAt: t0,
        softExpiresAt: t0 + 10_000,
        hardExpiresAt: t0 + 50_000,
        contentHash: "stale-h",
      });
      store.upsert({
        sourceKind: "tool",
        sourceName: "docs_lookup",
        cacheKey: "tool:docs_lookup:1",
        normalizedQuery: "node 22 lts hidden",
        summary: "Node.js 22 secret non-rag entry",
        indexForRag: false,
        volatility: "evergreen",
        fetchedAt: t0 + 5_000,
        softExpiresAt: t0 + 50_000,
        hardExpiresAt: t0 + 100_000,
        contentHash: "norag-h",
      });
      store.upsert({
        sourceKind: "mcp",
        sourceName: "mcp:docs:search",
        cacheKey: "tool:mcp:docs:search:2",
        normalizedQuery: "node 22 lts release",
        summary: "Node.js 22 LTS release timeline from official MCP docs.",
        volatility: "medium",
        fetchedAt: t0 + 12_000,
        softExpiresAt: t0 + 50_000,
        hardExpiresAt: t0 + 100_000,
        contentHash: "fresh-h",
      });

      const withStale = store.search({
        query: "Node 22 LTS",
        limit: 10,
        now: t0 + 20_000,
        includeStale: true,
      });
      expect(withStale.length).toBe(2);
      expect(withStale[0].freshness).toBe("fresh");
      expect(withStale[1].freshness).toBe("stale");
      expect(withStale.some((r) => r.entry.summary.includes("non-rag"))).toBe(false);

      const freshOnly = store.search({
        query: "Node 22 LTS",
        limit: 10,
        now: t0 + 20_000,
        includeStale: false,
      });
      expect(freshOnly.length).toBe(1);
      expect(freshOnly[0].entry.sourceKind).toBe("mcp");
    });

    it("prunes expired entries and enforces maxEntries cap", () => {
      const t0 = 1_700_000_000_000;
      for (let i = 0; i < 4; i++) {
        store.upsert({
          sourceKind: "web_search",
          sourceName: "web_search",
          normalizedQuery: `topic-${i}`,
          summary: `summary for topic ${i}`,
          volatility: "short",
          fetchedAt: t0 + i * 1000,
          softExpiresAt: t0 + i * 1000 + 5_000,
          hardExpiresAt: i === 0 ? t0 + 2_000 : t0 + 50_000,
          contentHash: `h-${i}`,
        });
      }

      const removed = store.prune({ now: t0 + 10_000, maxEntries: 2 });
      expect(removed).toBe(2);
      expect(store.getStats(t0 + 10_000).entries).toBe(2);
    });
  });
}

runSharedStoreSuite("InMemory", () => new InMemoryExternalCacheStore());
runSharedStoreSuite("SQLite :memory:", () => new SQLiteExternalCacheStore({ dbPath: ":memory:" }));

describe("SQLiteExternalCacheStore physical isolation & schema", () => {
  it("stays isolated from ai_kb_* / ai_tag_kb_* tables on the same database connection", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-ext-cache-"));
    const dbPath = path.join(tmpDir, "shared.db");
    const storage = new SQLiteStorage({ dbPath });
    const kbStore = new SQLiteKnowledgeStore({ db: storage.getRawDatabase(), ownsConnection: false });
    const cacheStore = new SQLiteExternalCacheStore({
      db: storage.getRawDatabase(),
      ownsConnection: false,
    });

    try {
      kbStore.upsertKbSource({ id: "docs", mode: "rag" });
      kbStore.upsertKbDocument({
        kbId: "docs",
        docId: "guide.md",
        contentHash: "k1",
        tokens: 10,
        chunks: [{ heading: "Intro", content: "Official authoritative product policy.", tokens: 10 }],
      });

      const t0 = Date.now();
      cacheStore.upsert({
        sourceKind: "web_search",
        sourceName: "web_search",
        normalizedQuery: "official product news",
        summary: "Cached public news article from web search.",
        volatility: "short",
        fetchedAt: t0,
        softExpiresAt: t0 + 60_000,
        hardExpiresAt: t0 + 120_000,
        contentHash: "w1",
      });

      expect(cacheStore.clear()).toBe(1);
      expect(kbStore.getStats().kb.docs).toBe(1);
      expect(cacheStore.getStats().entries).toBe(0);

      const migRow = storage
        .getRawDatabase()
        .prepare("SELECT version FROM ai_schema_migrations WHERE component = 'external_cache_storage'")
        .get() as { version: number } | undefined;
      expect(migRow?.version).toBe(EXTERNAL_CACHE_SCHEMA_VERSION);
    } finally {
      cacheStore.close();
      kbStore.close();
      storage.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
