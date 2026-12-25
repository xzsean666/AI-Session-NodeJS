import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ExternalCacheService } from "../../src/knowledge/external-cache-service.js";
import {
  areEntriesCompatibleForMerge,
  computeExternalCacheRelevance,
  computeToolCacheKey,
  normalizeToolCacheArgs,
  summarizeJsonForCache,
} from "../../src/knowledge/external-cache-utils.js";
import { InMemoryExternalCacheStore } from "../../src/storage/external-cache-store-inmemory.js";
import { SQLiteExternalCacheStore } from "../../src/storage/sqlite-external-cache-store.js";
import { parseAndVerifyWebCacheBlock } from "../../src/knowledge/external-cache-extractor.js";
import type { IExternalCacheStore } from "../../src/storage/external-cache-store-interface.js";

function seedBenchmarkCorpus(svc: ExternalCacheService, now: number): void {
  // Entry 1: Chain branch A (CN)
  svc.saveWebSearchResult({
    userQuery: "星辰拉面涩谷店可以预约吗？营业时间和电话多少？",
    capturedJson: JSON.stringify({
      topic: "星辰拉面 涩谷店 预约与营业时间",
      subject: "星辰拉面 涩谷店",
      queries: ["星辰拉面 涩谷店 预约 营业时间"],
      summary: "星辰拉面涩谷店不接受提前预约，需现场排队，24小时营业。",
      facts: ["地址：东京都涩谷区神南1-1-1", "24小时营业", "不接受预约"],
      volatility: "medium",
      sources: ["https://starchain.example/shop/shibuya"],
      isPublic: true,
    }),
    searchEvents: [
      {
        type: "web_search",
        callId: "c1",
        status: "completed",
        query: "星辰拉面 涩谷店 预约 营业时间",
        sources: [{ url: "https://starchain.example/shop/shibuya", title: "星辰拉面 涩谷店" }],
      },
    ],
    now,
  });

  // Entry 2: Different venue in same district (CN)
  svc.saveWebSearchResult({
    userQuery: "云端烤肉涩谷店预约取消政策和包间费用",
    capturedJson: JSON.stringify({
      topic: "云端烤肉 涩谷店 预约政策",
      subject: "云端烤肉 涩谷店",
      queries: ["云端烤肉 涩谷店 预约 取消"],
      summary: "云端烤肉涩谷店可通过官网预约，包间有额外服务费。",
      facts: ["接受官网和电话预约", "取消需提前24小时联系"],
      volatility: "medium",
      sources: ["https://cloudgrill.example/shop/shibuya"],
      isPublic: true,
    }),
    searchEvents: [
      {
        type: "web_search",
        callId: "c2",
        status: "completed",
        query: "云端烤肉 涩谷店 预约 取消",
        sources: [{ url: "https://cloudgrill.example/shop/shibuya", title: "云端烤肉 涩谷店" }],
      },
    ],
    now,
  });

  // Entry 3: Versioned technical doc (EN)
  svc.saveWebSearchResult({
    userQuery: "Next.js 15 fetch caching defaults",
    capturedJson: JSON.stringify({
      topic: "Next.js 15 Caching",
      subject: "Next.js 15",
      queries: ["Next.js 15 fetch caching"],
      summary: "In Next.js 15, fetch requests are uncached by default unless opted in.",
      facts: ["GET route handlers are uncached by default"],
      volatility: "medium",
      sources: ["https://nextjs.org/docs/app/guides/caching"],
      isPublic: true,
    }),
    searchEvents: [
      {
        type: "web_search",
        callId: "c3",
        status: "completed",
        query: "Next.js 15 fetch caching",
        sources: [{ url: "https://nextjs.org/docs/app/guides/caching", title: "Next.js Caching Docs" }],
      },
    ],
    now,
  });

  // Entry 4: Tool detail output with structured keys (no generic English field-label spam)
  svc.upsert({
    sourceKind: "tool",
    sourceName: "lookup_entity",
    cacheKey: computeToolCacheKey("lookup_entity", { id: "ENT_STAR_SHIBUYA" }),
    normalizedQuery: "lookup_entity ENT_STAR_SHIBUYA",
    topic: "星辰拉面 涩谷店",
    subject: "星辰拉面 涩谷店",
    aliases: ["star ramen shibuya"],
    summary: summarizeJsonForCache(
      JSON.stringify({
        ok: true,
        name: "星辰拉面 涩谷店",
        address: "东京都涩谷区神南1-1-1",
        phone: "03-0000-1111",
        reservable: false,
      })
    ),
    facts: [],
    rawResult: JSON.stringify({ ok: true, id: "ENT_STAR_SHIBUYA" }),
    sources: [{ url: "https://starchain.example/shop/shibuya", title: "星辰拉面 涩谷店" }],
    indexForRag: true,
    volatility: "short",
    fetchedAt: now,
    softExpiresAt: now + 1_800_000,
    hardExpiresAt: now + 3_600_000,
    contentHash: "ent-1",
  });
}

function runQuantitativeBenchmark(label: string, createStore: () => IExternalCacheStore) {
  describe(`ExternalCache Quantitative Benchmark (${label})`, () => {
    let store: IExternalCacheStore;

    afterEach(() => {
      store?.close();
    });

    it("achieves high precision, 0% cross-talk, 0% merge collision, and 0% realtime leakage", () => {
      store = createStore();
      store.init();
      const hooksLog = { hits: 0, misses: 0, saves: 0 };
      const svc = new ExternalCacheService(store, {
        defaultLimit: 3,
        defaultMaxTokens: 800,
        includeStale: true,
        hooks: {
          onHit: () => {
            hooksLog.hits++;
          },
          onMiss: () => {
            hooksLog.misses++;
          },
          onSave: (e) => {
            if (e.saved) hooksLog.saves++;
          },
        },
      });
      const now = Date.now();
      seedBenchmarkCorpus(svc, now);

      // 1. Positive queries (MUST hit expected subject)
      const positives: Array<{ query: string; expectedSubstr: string; history?: Array<{ role: string; content: unknown }> }> = [
        { query: "星辰拉面涩谷店可以预约吗？", expectedSubstr: "星辰拉面 涩谷店" },
        { query: "涩谷星辰拉面的营业时间", expectedSubstr: "星辰拉面 涩谷店" },
        { query: "云端烤肉涩谷店取消预约怎么处理", expectedSubstr: "云端烤肉 涩谷店" },
        { query: "How does Next.js 15 fetch caching work?", expectedSubstr: "Next.js 15" },
        {
          query: "这家可以预约吗？",
          expectedSubstr: "星辰拉面 涩谷店",
          history: [{ role: "user", content: "星辰拉面 涩谷店" }],
        },
      ];

      let tp = 0;
      for (const p of positives) {
        const ctx = svc.buildContext({ query: p.query, history: p.history, now });
        const matched = ctx.entries.some(
          (e) =>
            (e.entry.subject ?? e.entry.topic ?? "").includes(p.expectedSubstr)
        );
        if (matched) tp++;
        expect(matched, `[${label}] expected positive hit for "${p.query}"`).toBe(true);
      }

      // 2. Negative queries (MUST NOT cross-talk / inject ANY entry)
      const negatives: Array<{ query: string; history?: Array<{ role: string; content: unknown }> }> = [
        { query: "涩谷的Aurora拉面可以预约吗？营业时间和电话多少？" },
        { query: "涩谷的极光寿司营业时间" },
        { query: "Aurora Shibuya reservation phone" },
        { query: "星辰拉面新宿店的电话和预约规则" },
        { query: "银座的某家餐厅怎么预约" },
        { query: "随便问一家餐厅 phone" },
        { query: "Next.js 14 fetch caching defaults" },
        {
          // Short standalone query for a DIFFERENT entity right after talking about 星辰拉面 涩谷店
          query: "极光寿司怎么样",
          history: [{ role: "user", content: "星辰拉面 涩谷店 营业时间" }],
        },
      ];

      let fp = 0;
      let wastedTokens = 0;
      for (const n of negatives) {
        const ctx = svc.buildContext({ query: n.query, history: n.history, now });
        if (ctx.entries.length > 0) {
          fp++;
          wastedTokens += ctx.injectedTokens;
        }
        expect(
          ctx.entries.map((e) => ({
            topic: e.entry.topic,
            score: Number(e.score.toFixed(3)),
            by: e.matchedBy,
          })),
          `[${label}] unexpected cross-talk for "${n.query}"`
        ).toEqual([]);
      }

      // 3. Realtime queries (MUST skip retrieval completely)
      const realtimeQueries = [
        "星辰拉面 涩谷店 今天营业吗？",
        "星辰拉面 涩谷店 现在开门吗？",
        "星辰拉面 涩谷店 open now",
        "星辰拉面 最新营业状态",
        "Tokyo weather today",
      ];
      let rtLeaks = 0;
      for (const q of realtimeQueries) {
        const ctx = svc.buildContext({ query: q, now });
        if (ctx.entries.length > 0) rtLeaks++;
        expect(ctx.entries, `[${label}] realtime leak for "${q}"`).toEqual([]);
      }

      // 4. Merge collision guard (distinct branches/versions sharing a common FAQ/docs URL)
      const b1 = svc.saveWebSearchResult({
        userQuery: "品牌X 银座店 取消规则",
        capturedJson: JSON.stringify({
          topic: "品牌X 银座店",
          subject: "品牌X 银座店",
          queries: ["品牌X 银座店"],
          summary: "品牌X银座店仅限现场排队，不接受提前预约。",
          facts: ["银座店不可预约"],
          volatility: "medium",
          sources: ["https://brandx.example/faq"],
          isPublic: true,
        }),
        searchEvents: [
          {
            type: "web_search",
            callId: "m1",
            status: "completed",
            query: "品牌X 银座店",
            sources: [{ url: "https://brandx.example/faq" }],
          },
        ],
        now,
      });
      const b2 = svc.saveWebSearchResult({
        userQuery: "品牌X 六本木店 取消规则",
        capturedJson: JSON.stringify({
          topic: "品牌X 六本木店",
          subject: "品牌X 六本木店",
          queries: ["品牌X 六本木店"],
          summary: "品牌X六本木店支持官网提前30天预约。",
          facts: ["六本木店可提前预约"],
          volatility: "medium",
          sources: ["https://brandx.example/faq"],
          isPublic: true,
        }),
        searchEvents: [
          {
            type: "web_search",
            callId: "m2",
            status: "completed",
            query: "品牌X 六本木店",
            sources: [{ url: "https://brandx.example/faq" }],
          },
        ],
        now: now + 1000,
      });
      expect(b1?.id).not.toBe(b2?.id);

      // Verify b1 was NOT polluted with b2's aliases
      const b1Fresh = svc.getById(b1!.id);
      expect(b1Fresh?.summary).toContain("银座店");
      expect(b1Fresh?.aliases.join(" ")).not.toContain("六本木");

      // Version merge conflict guard (without explicit subject)
      expect(
        areEntriesCompatibleForMerge(
          { topic: "Next.js 14 Caching", normalizedQuery: "nextjs 14 caching", aliases: [] },
          { topic: "Next.js 15 Caching", normalizedQuery: "nextjs 15 caching", aliases: [] }
        )
      ).toBe(false);

      // Compatible phrasing merge still works
      expect(
        areEntriesCompatibleForMerge(
          { topic: "Next.js 15 Caching", normalizedQuery: "nextjs 15 caching", aliases: [] },
          { topic: "Next.js Fetch Caching Updated", normalizedQuery: "how does fetch caching work in nextjs 15", aliases: [] }
        )
      ).toBe(true);

      // 5. Multi-source missing-sources guard in web_search extraction
      const multiSourceOmitted = parseAndVerifyWebCacheBlock({
        capturedJson: JSON.stringify({
          topic: "Comparison result",
          summary: "Summary without explicit source selection across multiple URLs.",
          volatility: "medium",
          isPublic: true,
        }),
        userQuery: "Compare A and B",
        searchEvents: [
          {
            type: "web_search",
            callId: "ms1",
            status: "completed",
            query: "A vs B",
            sources: [{ url: "https://a.example/page" }, { url: "https://b.example/page" }],
          },
        ],
      });
      expect(multiSourceOmitted?.sources).toEqual([]);

      // 6. Quantitative metrics verification
      const recall = tp / positives.length;
      const crossTalkRate = fp / negatives.length;
      const realtimeLeakRate = rtLeaks / realtimeQueries.length;
      const metrics = svc.getMetrics();

      expect(recall).toBe(1);
      expect(crossTalkRate).toBe(0);
      expect(realtimeLeakRate).toBe(0);
      expect(wastedTokens).toBe(0);
      expect(metrics.ragHits).toBe(positives.length);
      expect(metrics.ragSkippedRealtime).toBe(realtimeQueries.length);
      expect(hooksLog.hits).toBe(positives.length);
      expect(hooksLog.saves).toBeGreaterThanOrEqual(5);

      // Confirm unified [0, 1] score scale and explicit subject label + 3-step verification rule
      const rel = computeExternalCacheRelevance(b1Fresh!, "品牌X 银座店 取消规则");
      expect(rel.score).toBeGreaterThanOrEqual(0);
      expect(rel.score).toBeLessThanOrEqual(1);
      const formatted = svc.buildContext({ query: "品牌X 银座店 取消规则", now }).formattedContext;
      expect(formatted).toContain("subject: 品牌X 银座店");
      expect(formatted).toContain("verify ALL three");
    });

    it("passes adversarial structural guards (versions, boundaries, aliases, URL sanitization) and 500-entry scale", () => {
      store = createStore();
      store.init();
      const svc = new ExternalCacheService(store, {
        defaultLimit: 3,
        defaultMaxTokens: 800,
        includeStale: true,
      });
      const now = Date.now();

      const seed = (topic: string, subject: string, summary: string, url: string, aliases: string[] = []) => {
        svc.upsert({
          sourceKind: "web_search",
          sourceName: "web_search",
          normalizedQuery: topic.toLowerCase(),
          topic,
          subject,
          aliases,
          summary,
          sources: [{ url, title: topic }],
          indexForRag: true,
          volatility: "medium",
          fetchedAt: now,
          softExpiresAt: now + 86_400_000,
          hardExpiresAt: now + 172_800_000,
          contentHash: `${topic}-${Math.random()}`,
        });
      };

      seed("GPT-4 API pricing", "GPT-4", "Pricing for GPT-4 API tokens.", "https://api.example/gpt4");
      seed("Java language overview", "Java", "Java is a statically typed JVM language.", "https://java.example/docs");
      seed("Cafe East Branch", "Cafe East Branch", "Open daily, cash only.", "https://cafe.example/east");
      seed("一蘭 渋谷センター街店", "一蘭 渋谷センター街店", "予約不可。24時間営業。", "https://ichiran.example/shibuya");
      seed("星巴克 涩谷1号店", "星巴克 涩谷1号店", "早上7点营业。", "https://sbux.example/s1");
      seed("Star Ramen Shibuya", "Star Ramen Shibuya", "Unlike Aurora Sushi, no reservations.", "https://star.example/shibuya");

      // Structural negatives: MUST return 0 hits
      expect(svc.buildContext({ query: "GPT-4.1 API pricing", now }).entries).toEqual([]);
      expect(svc.buildContext({ query: "GPT-4o API pricing", now }).entries).toEqual([]);
      expect(svc.buildContext({ query: "JavaScript async await tutorial", now }).entries).toEqual([]);
      expect(svc.buildContext({ query: "一蘭 新宿歌舞伎町店 予約", now }).entries).toEqual([]);
      expect(svc.buildContext({ query: "星巴克 涩谷2号店 几点开门", now }).entries).toEqual([]);
      expect(svc.buildContext({ query: "Cafe West Branch hours", now }).entries).toEqual([]);
      expect(svc.buildContext({ query: "Aurora Sushi reservation policy", now }).entries).toEqual([]);

      // Multi-attribute query on an exact multi-token subject: MUST hit (no over-filtering!)
      const eastCtx = svc.buildContext({ query: "Cafe East Branch payment options", now });
      expect(eastCtx.entries.some((e) => e.entry.subject === "Cafe East Branch")).toBe(true);

      // Exact token-set merge conflict guards (no substring merges)
      expect(
        areEntriesCompatibleForMerge(
          { topic: "Java tutorial", normalizedQuery: "java tutorial", aliases: [] },
          { topic: "JavaScript tutorial", normalizedQuery: "javascript tutorial", aliases: [] }
        )
      ).toBe(false);
      expect(
        areEntriesCompatibleForMerge(
          { topic: "GPT-4 pricing", normalizedQuery: "gpt-4 pricing", aliases: [] },
          { topic: "GPT-4o pricing", normalizedQuery: "gpt-4o pricing", aliases: [] }
        )
      ).toBe(false);
      expect(
        areEntriesCompatibleForMerge(
          { topic: "GPT-4 pricing", normalizedQuery: "gpt-4 pricing", aliases: [] },
          { topic: "GPT-4.1 pricing", normalizedQuery: "gpt-4.1 pricing", aliases: [] }
        )
      ).toBe(false);

      // Explicit cross-lingual aliases emitted by web_search extractor enable exact zero-vector recall
      const parsedWithAliases = parseAndVerifyWebCacheBlock({
        capturedJson: JSON.stringify({
          topic: "BrandZ Shibuya Branch",
          subject: "BrandZ Shibuya",
          aliases: ["BrandZ 涩谷店", "ブランドZ 渋谷"],
          summary: "BrandZ Shibuya accepts online reservations up to 14 days ahead.",
          volatility: "medium",
          sources: ["https://brandz.example/shibuya"],
          isPublic: true,
        }),
        userQuery: "BrandZ Shibuya reservation",
        citations: [{ url: "https://brandz.example/shibuya", title: "BrandZ Shibuya" }],
        now,
      });
      expect(parsedWithAliases?.aliases).toContain("brandz 涩谷店");
      expect(parsedWithAliases?.aliases).toContain("ブランドz 渋谷");
      svc.upsert(parsedWithAliases!);
      const aliasHit = svc.buildContext({ query: "BrandZ 涩谷店", now });
      expect(aliasHit.entries[0]?.entry.subject).toBe("BrandZ Shibuya");

      // Direct upsert non-http(s) URL is stripped from rendered context
      seed("Unsafe URL Test", "Unsafe URL Test", "Summary text for unsafe URL test.", "javascript:alert(1)");
      const safeRendered = svc.buildContext({ query: "Unsafe URL Test", now }).formattedContext;
      expect(safeRendered).not.toContain("javascript:");

      // 500-entry same-district scale benchmark (accuracy + latency)
      for (let i = 0; i < 500; i++) {
        seed(`Venue${i} 涩谷店 营业时间与预约`, `Venue${i} 涩谷店`, `Venue${i}位于涩谷。`, `https://v${i}.example/shibuya`);
      }
      const durations: number[] = [];
      let scaleTp = 0;
      let scaleFp = 0;
      for (let i = 0; i < 20; i++) {
        const t0 = performance.now();
        const hitCtx = svc.buildContext({ query: `Venue${i * 10} 涩谷店 营业时间`, now });
        durations.push(performance.now() - t0);
        if (hitCtx.entries.some((e) => e.entry.subject === `Venue${i * 10} 涩谷店`)) scaleTp++;

        const t1 = performance.now();
        const missCtx = svc.buildContext({ query: `UnseenBrand${i} 涩谷店 营业时间和电话`, now });
        durations.push(performance.now() - t1);
        if (missCtx.entries.length > 0) scaleFp++;
      }
      durations.sort((a, b) => a - b);
      const p95Ms = durations[Math.floor(durations.length * 0.95)];
      expect(scaleTp).toBe(20);
      expect(scaleFp).toBe(0);
      // SQLite uses FTS5; InMemory linearly scans all 500 entries (allow extra headroom under parallel Vitest)
      expect(p95Ms).toBeLessThan(label === "InMemory" ? 60 : 15);
    });
  });
}

runQuantitativeBenchmark("InMemory", () => new InMemoryExternalCacheStore());
runQuantitativeBenchmark("SQLite unicode61", () => new SQLiteExternalCacheStore({ dbPath: ":memory:", tokenizer: "unicode61" }));
runQuantitativeBenchmark("SQLite trigram", () => new SQLiteExternalCacheStore({ dbPath: ":memory:", tokenizer: "trigram" }));

describe("ExternalCache exact normalization & tokenizer migration", () => {
  it("normalizes equivalent tool arguments to maximize safe exact cache hits", () => {
    const k1 = computeToolCacheKey(
      "search_places",
      { query: "  Star  Ramen Shibuya ", lat: 35.65912, lng: 139.70056, unused: "" },
      (args) => normalizeToolCacheArgs(args, { roundDecimals: 3, roundKeys: ["lat", "lng"] })
    );
    const k2 = computeToolCacheKey(
      "search_places",
      { lng: 139.70089, query: "star ramen shibuya", lat: 35.65941, unused: undefined },
      (args) => normalizeToolCacheArgs(args, { roundDecimals: 3, roundKeys: ["lat", "lng"] })
    );
    const k3 = computeToolCacheKey(
      "search_places",
      { query: "aurora sushi shibuya", lat: 35.65941, lng: 139.70089 },
      (args) => normalizeToolCacheArgs(args, { roundDecimals: 3, roundKeys: ["lat", "lng"] })
    );
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it("auto-rebuilds ai_ext_cache_fts cleanly when switching tokenizer from unicode61 to trigram", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-ext-cache-tok-"));
    const dbPath = path.join(tmpDir, "cache.db");
    try {
      const store1 = new SQLiteExternalCacheStore({ dbPath, tokenizer: "unicode61" });
      const now = Date.now();
      store1.upsert({
        sourceKind: "web_search",
        sourceName: "web_search",
        normalizedQuery: "星辰拉面 涩谷店 营业时间",
        topic: "星辰拉面 涩谷店",
        subject: "星辰拉面 涩谷店",
        summary: "星辰拉面涩谷店24小时营业，不接受预约。",
        volatility: "medium",
        fetchedAt: now,
        softExpiresAt: now + 60_000,
        hardExpiresAt: now + 120_000,
        contentHash: "h-tok",
      });
      store1.close();

      // Reopen same DB with trigram tokenizer -> should auto-rebuild FTS5 without losing entries
      const store2 = new SQLiteExternalCacheStore({ dbPath, tokenizer: "trigram" });
      expect(store2.getStats(now).entries).toBe(1);
      const hits = store2.search({ query: "星辰拉面涩谷店营业时间", limit: 3, now });
      expect(hits.length).toBe(1);
      expect(hits[0].entry.subject).toBe("星辰拉面 涩谷店");
      store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
