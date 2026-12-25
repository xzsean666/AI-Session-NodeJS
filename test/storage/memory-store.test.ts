import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SQLiteStorage } from "../../src/storage/sqlite-storage.js";
import { SQLiteMemoryStorage } from "../../src/storage/sqlite-memory-store.js";
import { InMemoryMemoryStorage } from "../../src/storage/memory-store-inmemory.js";
import type { IMemoryStorage } from "../../src/storage/memory-storage-interface.js";

function runMemoryStorageContract(
  name: string,
  createStore: () => { store: IMemoryStorage; cleanup?: () => void }
) {
  describe(`IMemoryStorage contract (${name})`, () => {
    it("supports full CRUD, tag listing, stats, and audit events", async () => {
      const { store, cleanup } = createStore();
      try {
        await store.init();

        const created = await store.save({
          scope: "user:u1",
          tags: ["coding", "prefs"],
          summary: "User prefers TypeScript strict mode and dark theme.",
          kind: "preference",
          importance: 0.9,
          pinned: true,
          contentHash: "hash_1",
          tokens: 12,
          keywords: ["typescript", "strict", "暗黑", "主题"],
        });

        expect(created.id).toBeTruthy();
        expect(created.tags).toEqual(["coding", "prefs"]);
        expect(created.pinned).toBe(true);

        const loaded = await store.getById(created.id);
        expect(loaded?.summary).toBe(created.summary);

        const updated = await store.update(created.id, {
          summary: "User strongly prefers TypeScript strict mode.",
          importance: 0.95,
        });
        expect(updated?.importance).toBe(0.95);

        await store.logEvent(created.id, "user:u1", "add", "Initial save");
        const events = await store.getEvents(created.id);
        expect(events).toHaveLength(1);
        expect(events[0].action).toBe("add");

        await store.recordHits([created.id], 5000);
        expect((await store.getById(created.id))?.hitCount).toBe(1);
        expect((await store.getById(created.id))?.lastAccessedAt).toBe(5000);

        const tags = await store.listTags("user:u1");
        expect(tags).toHaveLength(2);
        expect(tags[0].pinnedCount).toBe(1);

        const stats = await store.getStats("user:u1");
        expect(stats.activeMemories).toBe(1);
        expect(stats.pinnedMemories).toBe(1);
        expect(stats.totalTokens).toBe(12);

        expect(await store.delete(created.id, false)).toBe(true);
        expect((await store.getById(created.id))?.status).toBe("deleted");
        expect(await store.delete(created.id, true)).toBe(true);
        expect(await store.getById(created.id)).toBeNull();
      } finally {
        await store.close();
        cleanup?.();
      }
    });

    it("handles keyword any/all modes, 2-char Chinese words, prefix matches, and FTS5 safety", async () => {
      const { store, cleanup } = createStore();
      try {
        await store.init();

        await store.save({
          scope: "user:u1",
          tags: ["support"],
          summary: "退款流程遇到 ERR_SQLITE_BUSY 报错时需要重试三次。",
          kind: "rule",
          importance: 0.8,
          contentHash: "h_refund",
          tokens: 20,
          keywords: ["退款", "报错", "err_sqlite_busy", "retry"],
          createdAt: 1000,
        });

        await store.save({
          scope: "user:u1",
          tags: ["support"],
          summary: "退款一般会在 3 个工作日内原路返回。",
          kind: "fact",
          importance: 0.6,
          contentHash: "h_refund_time",
          tokens: 18,
          keywords: ["退款", "工作日"],
          createdAt: 2000,
        });

        // 2-char Chinese word + any mode
        const anyHits = await store.queryByKeywords({
          scope: "user:u1",
          tags: ["support"],
          keywords: ["退款", "报错"],
          matchMode: "any",
        });
        expect(anyHits).toHaveLength(2);
        expect(anyHits[0].memory.createdAt).toBe(2000);

        // all mode requires both keywords
        const allHits = await store.queryByKeywords({
          scope: "user:u1",
          tags: ["support"],
          keywords: ["退款", "报错"],
          matchMode: "all",
        });
        expect(allHits).toHaveLength(1);
        expect(allHits[0].memory.summary).toContain("ERR_SQLITE_BUSY");

        // prefix match
        const prefixHits = await store.queryByKeywords({
          scope: "user:u1",
          tags: ["support"],
          keywords: ["err_sqlite"],
        });
        expect(prefixHits).toHaveLength(1);
        expect(prefixHits[0].prefixMatches).toBe(1);

        // FTS5 query with special/reserved operators must not throw
        const ftsHits = await store.queryByFTS({
          scope: "user:u1",
          tags: ["support"],
          query: '退款 OR NOT "ERR_SQLITE_BUSY*" -foo',
        });
        expect(ftsHits.length).toBeGreaterThanOrEqual(1);
        expect(ftsHits[0].memory.summary).toContain("ERR_SQLITE_BUSY");
      } finally {
        await store.close();
        cleanup?.();
      }
    });

    it("enforces IDF frequencies, idempotency, strict scope isolation, tag ops, and pinned-safe pruning", async () => {
      const { store, cleanup } = createStore();
      try {
        await store.init();

        // Idempotency via (scope, sourceMsgId, contentHash)
        await store.save({
          scope: "user:u1",
          tags: ["work"],
          summary: "Project alpha deadline is Friday.",
          contentHash: "hash_alpha",
          sourceMsgId: "msg_1",
          tokens: 10,
          keywords: ["alpha", "deadline"],
        });
        expect(await store.findBySourceMessage("user:u1", "msg_1", "hash_alpha")).not.toBeNull();
        expect(() =>
          store.save({
            scope: "user:u1",
            tags: ["work"],
            summary: "Project alpha deadline is Friday.",
            contentHash: "hash_alpha",
            sourceMsgId: "msg_1",
            tokens: 10,
            keywords: ["alpha", "deadline"],
          })
        ).toThrow();

        // Same contentHash in different scope is strictly isolated
        const sharedRec = await store.save({
          scope: "project:crm",
          tags: ["work"],
          summary: "Project alpha deadline is Friday.",
          contentHash: "hash_alpha",
          sourceMsgId: "msg_1",
          tokens: 10,
          keywords: ["alpha", "deadline"],
        });
        expect(sharedRec.scope).toBe("project:crm");

        // IDF frequencies inside user:u1
        await store.save({
          scope: "user:u1",
          tags: ["work"],
          summary: "Alpha API uses OAuth.",
          contentHash: "hash_alpha_2",
          tokens: 8,
          keywords: ["alpha", "oauth"],
        });
        const idf = await store.getKeywordDocumentFrequencies("user:u1", ["work"], ["alpha", "oauth"]);
        expect(idf.totalActiveMemories).toBe(2);
        expect(idf.frequencies.get("alpha")).toBe(2);
        expect(idf.frequencies.get("oauth")).toBe(1);

        // Tag rename / merge / clear only affect target scope
        expect(await store.renameTag("user:u1", "work", "eng")).toBe(2);
        expect((await store.list({ scope: "project:crm", tags: ["work"] }))).toHaveLength(1);
        expect(await store.mergeTags("user:u1", ["eng"], "merged")).toBe(2);
        expect((await store.list({ scope: "user:u1", tags: ["merged"] }))).toHaveLength(2);

        // Prune preserves pinned entries
        const p = await store.save({
          scope: "user:u1",
          tags: ["prune"],
          summary: "Pinned rule",
          pinned: true,
          importance: 0.1,
          contentHash: "p1",
          tokens: 5,
          keywords: ["rule"],
        });
        await store.save({
          scope: "user:u1",
          tags: ["prune"],
          summary: "Low imp 1",
          importance: 0.1,
          contentHash: "p2",
          tokens: 5,
          keywords: ["low1"],
        });
        await store.save({
          scope: "user:u1",
          tags: ["prune"],
          summary: "High imp 2",
          importance: 0.9,
          contentHash: "p3",
          tokens: 5,
          keywords: ["high2"],
        });
        const pruned = await store.pruneTag("user:u1", "prune", 2);
        expect(pruned.archivedIds).toHaveLength(1);
        expect((await store.getById(p.id))?.status).toBe("active");

        // Clearing user:u1 does not touch project:crm
        await store.clearTag("user:u1", "merged", true);
        expect(await store.list({ scope: "project:crm", tags: ["work"] })).toHaveLength(1);
      } finally {
        await store.close();
        cleanup?.();
      }
    });

    it("filters expiresAt, lookbackDays, list facets, empty queries, and soft vs hard clearTag consistently", async () => {
      const { store, cleanup } = createStore();
      try {
        await store.init();
        const now = Date.now();
        const day = 86_400_000;

        // Empty query guards
        expect(await store.queryByKeywords({ scope: "user:u1", tags: [], keywords: ["x"] })).toEqual([]);
        expect(await store.queryByKeywords({ scope: "user:u1", tags: ["t"], keywords: [] })).toEqual([]);
        expect(await store.queryByFTS({ scope: "user:u1", tags: [], query: "x" })).toEqual([]);
        expect(await store.queryByFTS({ scope: "user:u1", tags: ["t"], query: "!!!" })).toEqual([]);
        expect(await store.update("nope", { summary: "x" })).toBeNull();
        expect(await store.delete("nope")).toBe(false);

        const activeFresh = await store.save({
          scope: "user:u1",
          tags: ["t1", "t2"],
          summary: "Alpha active fresh record",
          kind: "rule",
          pinned: true,
          contentHash: "e_fresh",
          tokens: 10,
          keywords: ["alpha", "fresh"],
          createdAt: now,
          updatedAt: now,
        });
        await store.save({
          scope: "user:u1",
          tags: ["t1"],
          summary: "Alpha expired record",
          kind: "episode",
          contentHash: "e_exp",
          tokens: 10,
          keywords: ["alpha", "expired"],
          expiresAt: now - 5000,
          createdAt: now,
        });
        await store.save({
          scope: "user:u1",
          tags: ["t1"],
          summary: "Alpha old record",
          kind: "fact",
          contentHash: "e_old",
          tokens: 10,
          keywords: ["alpha", "old"],
          createdAt: now - 30 * day,
        });

        // expiresAt & lookbackDays
        const kwRecent = await store.queryByKeywords({
          scope: "user:u1",
          tags: ["t1"],
          keywords: ["alpha"],
          lookbackDays: 7,
          now,
        });
        expect(kwRecent.map((h) => h.memory.id)).toEqual([activeFresh.id]);

        if ("supportsFTS5" in store && typeof (store as any).supportsFTS5 === "function" && (store as any).supportsFTS5()) {
          const ftsRecent = await store.queryByFTS({
            scope: "user:u1",
            tags: ["t1"],
            query: "alpha",
            lookbackDays: 7,
            now,
          });
          expect(ftsRecent.map((h) => h.memory.id)).toEqual([activeFresh.id]);
        }

        // list() filters
        expect(await store.list({ scope: "user:u1", kind: ["rule", "episode"] })).toHaveLength(2);
        expect(await store.list({ scope: "user:u1", pinned: true })).toHaveLength(1);
        expect(await store.list({ scope: "user:u1", since: now - day, until: now + day })).toHaveLength(2);
        expect(await store.list({ scope: "user:u1", limit: 1, offset: 1 })).toHaveLength(1);

        // Multi-tag record rename/merge preserves sibling tag
        await store.renameTag("user:u1", "t2", "t3");
        expect((await store.getById(activeFresh.id))?.tags.sort()).toEqual(["t1", "t3"]);

        // Soft clearTag detaches t1 from multi-tag record (keeping it alive under t3)
        // and soft-deletes the 2 single-tag records
        expect(await store.clearTag("user:u1", "t1", false)).toBe(3);
        const keptMultiTag = await store.getById(activeFresh.id);
        expect(keptMultiTag?.status).toBe("active");
        expect(keptMultiTag?.tags).toEqual(["t3"]);
        const statsAfterSoft = await store.getStats("user:u1", "t1");
        expect(statsAfterSoft.activeMemories).toBe(0);
        expect(statsAfterSoft.deletedMemories).toBe(2);
      } finally {
        await store.close();
        cleanup?.();
      }
    });
  });
}

runMemoryStorageContract("InMemoryMemoryStorage", () => ({
  store: new InMemoryMemoryStorage(),
}));

runMemoryStorageContract("SQLiteMemoryStorage (:memory:)", () => ({
  store: new SQLiteMemoryStorage({ dbPath: ":memory:" }),
}));

describe("SQLiteMemoryStorage connection modes", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      if (fs.existsSync(d)) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it("shares DatabaseSync connection with SQLiteStorage without closing it", async () => {
    const base = new SQLiteStorage({ dbPath: ":memory:" });
    const mem = new SQLiteMemoryStorage({ db: base.getRawDatabase() });
    expect(mem.supportsFTS5()).toBe(true);
    expect(base.getSchemaVersion("session_storage")).toBe(3);
    expect(base.getSchemaVersion("persistent_memory")).toBe(3);

    mem.save({
      scope: "user:u1",
      tags: ["shared-conn"],
      summary: "Stored on shared connection.",
      contentHash: "sc_1",
      tokens: 6,
      keywords: ["shared"],
    });
    mem.close();

    // Base session storage MUST still be open and usable!
    await base.saveSession({
      userId: "u1",
      sessionId: "s1",
      messages: [],
      createdAt: 1,
      updatedAt: 1,
    });
    expect(await base.loadSession("u1", "s1")).not.toBeNull();
    base.close();
  });

  it("supports standalone memoryDbPath persisted across reopen", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-mem-store-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "memories.db");

    const s1 = new SQLiteMemoryStorage({ dbPath });
    const rec = s1.save({
      scope: "user:u1",
      tags: ["persist"],
      summary: "Persisted across process restart.",
      contentHash: "persist_1",
      tokens: 8,
      keywords: ["persist", "restart"],
    });
    s1.close();

    const s2 = new SQLiteMemoryStorage({ dbPath });
    expect(s2.getById(rec.id)?.summary).toBe("Persisted across process restart.");
    s2.rebuildFTS();
    const fts = s2.queryByFTS({ scope: "user:u1", tags: ["persist"], query: "restart" });
    expect(fts).toHaveLength(1);
    s2.close();
  });

  it("handles >400 candidate IDs in SQLite queryByKeywords chunked SQL lookup", () => {
    const store = new SQLiteMemoryStorage({ dbPath: ":memory:" });
    const now = Date.now();
    for (let i = 0; i < 450; i++) {
      store.save({
        scope: "user:big",
        tags: ["bulk"],
        summary: `Bulk entry ${i}`,
        contentHash: `bulk_${i}`,
        tokens: 5,
        keywords: ["commonbulk", `k_${i}`],
        createdAt: now + i,
      });
    }
    const hits = store.queryByKeywords({
      scope: "user:big",
      tags: ["bulk"],
      keywords: ["commonbulk"],
      limit: 25,
      now: now + 1000,
    });
    expect(hits).toHaveLength(25);
    expect(hits[0].memory.summary).toBe("Bulk entry 449");
    store.close();
  });

  it("rebuilds ai_memories_fts when reopening with a different tokenizer", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-mem-fts-mig-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "memories.db");

    const s1 = new SQLiteMemoryStorage({ dbPath, tokenizer: "unicode61" });
    s1.save({
      scope: "user:u1",
      tags: ["default"],
      summary: "用户偏好靠窗双人桌且不吃香菜。",
      contentHash: "cjk_1",
      tokens: 12,
      keywords: ["香菜"],
    });
    s1.close();

    const s2 = new SQLiteMemoryStorage({ dbPath, tokenizer: "trigram" });
    const hits = s2.queryByFTS({ scope: "user:u1", tags: ["default"], query: "靠窗双人桌" });
    expect(hits).toHaveLength(1);
    expect(hits[0].memory.summary).toContain("靠窗双人桌");
    s2.close();
  });
});
