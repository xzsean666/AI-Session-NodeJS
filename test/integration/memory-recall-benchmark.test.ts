import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AIClient,
  SQLiteMemoryStorage,
  MemoryRetriever,
  parseScopedTag,
  type IProvider,
} from "../../src/index.js";

describe("Persistent Memory LOCOMO Replay & Performance Benchmark (TASK-020)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      if (fs.existsSync(d)) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it("replays single-hop recall, Chinese 2-char triggers, exact IDs, supersede evolution, and noise filtering", async () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async () => ({ role: "assistant", content: "ok" }),
      chatStream: async () => (async function* () {
        yield { delta: "", done: true };
      })(),
    };
    const client = new AIClient({
      provider: mockProvider,
      dbPath: ":memory:",
      memory: {
        storage: store,
        retention: { enableConflictResolution: true },
      },
    });

    const s1 = client.session({ userId: "u1", sessionId: "hop-1", memory: ["work", "prefs"] });
    await s1.remember({
      summary: "用户偏好浅色主题，预算上限为 5000 元。",
      keywords: ["浅色", "主题", "预算", "5000"],
      kind: "preference",
      importance: 0.85,
    });
    await s1.remember({
      summary: "商品 SKU-9021 发生 ERR_SQLITE_BUSY 报错时联系值班研发。",
      keywords: ["sku-9021", "err_sqlite_busy", "报错"],
      kind: "rule",
      importance: 0.9,
    });

    const s2 = client.session({ userId: "u1", sessionId: "hop-2", memory: ["work", "prefs"] });
    // Exact technical ID & error code recall
    const idHits = await s2.recall("SKU-9021 ERR_SQLITE_BUSY");
    expect(idHits.length).toBeGreaterThanOrEqual(1);
    expect(idHits[0].memory.summary).toContain("SKU-9021");

    // Chinese 2-char trigger ("预算")
    const zhHits = await s2.recall("我的预算是多少？");
    expect(zhHits.length).toBeGreaterThanOrEqual(1);
    expect(zhHits[0].memory.summary).toContain("5000");

    // Noise filtering ("你好谢谢收到") -> 0 hits
    expect(await s2.recall("你好")).toHaveLength(0);
    expect(await s2.recall("谢谢")).toHaveLength(0);
    expect(await s2.recall("收到")).toHaveLength(0);

    // Temporal supersede evolution: light -> dark theme
    await s2.remember({
      summary: "用户现在改为深色主题，不再使用浅色主题。",
      keywords: ["深色", "主题"],
      kind: "preference",
      importance: 0.95,
      supersedesHint: "浅色主题",
    });

    const s3 = client.session({ userId: "u1", sessionId: "hop-3", memory: ["prefs"] });
    const themeHits = await s3.recall("主题偏好");
    expect(themeHits).toHaveLength(1);
    expect(themeHits[0].memory.summary).toContain("深色");
    expect(themeHits[0].memory.supersedesId).toBeTruthy();

    await client.closeAsync();
  });

  it("retrieves from 2,000 SQLite memories across 10 tags with P95 latency < 10ms", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-mem-bench-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "bench.db");

    const store = new SQLiteMemoryStorage({ dbPath });
    const now = Date.now();
    const tags = Array.from({ length: 10 }, (_, i) => `tag${i}`);

    // Seed 2,000 memories deterministically
    for (let i = 0; i < 2000; i++) {
      const tag = tags[i % tags.length];
      store.save({
        scope: "user:bench",
        tags: [tag],
        summary: `Record ${i} for module_${i % 20} discussing deployment latency, cache tuning, and SQLite indexing.`,
        kind: i % 5 === 0 ? "rule" : "fact",
        importance: 0.4 + (i % 6) * 0.1,
        contentHash: `bench_hash_${i}`,
        tokens: 20,
        keywords: [`module_${i % 20}`, `item_${i}`, "deployment", "sqlite", tag],
        createdAt: now - i * 60_000,
      });
    }

    const retriever = new MemoryRetriever(store);
    const readTags = [parseScopedTag("tag0", "bench"), parseScopedTag("tag1", "bench")];
    const samples: number[] = [];

    // Warm up
    await retriever.retrieve({ query: "module_0 deployment", readTags, now });

    for (let i = 0; i < 50; i++) {
      const res = await retriever.retrieve({
        query: `module_${i % 20} item_${i * 10} sqlite`,
        readTags,
        now,
        recordHits: false,
      });
      samples.push(res.durationMs);
    }

    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95)];
    expect(p95).toBeLessThan(10);

    store.close();
  }, 20_000);

  it("handles 10 concurrent sessions writing to the same SQLite database without SQLITE_BUSY", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-mem-conc-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "conc.db");

    const mockProvider: IProvider = {
      protocol: "openai",
      chat: async (req) => ({
        role: "assistant",
        content: `ack:${req.sessionId}`,
      }),
      chatStream: async () => (async function* () {
        yield { delta: "", done: true };
      })(),
    };

    const client = new AIClient({ provider: mockProvider, dbPath });

    await Promise.all(
      Array.from({ length: 10 }, async (_, idx) => {
        const s = client.session({
          userId: `u_${idx}`,
          sessionId: `s_${idx}`,
          memory: ["work"],
        });
        await s.chat(`Hello from concurrent session ${idx}`);
        await s.remember({
          summary: `Concurrent memory entry number ${idx} stored cleanly.`,
          keywords: [`entry_${idx}`, "concurrent"],
        });
      })
    );

    await client.flushMemory();
    const stats = await client.memory.getStats();
    expect(stats.activeMemories).toBe(10);

    await client.closeAsync();
  });
});
