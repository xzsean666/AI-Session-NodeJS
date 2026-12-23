import { describe, it, expect } from "vitest";
import {
  ConflictError,
  SQLiteKnowledgeStore,
  SQLiteMemoryStorage,
  SQLiteStorage,
} from "../../src/index.js";

describe("SQLite Overhaul (v3 session / v2 knowledge / v3 memory)", () => {
  it("uses dedicated version column, drops redundant index, cascades FK deletes, and detects middle edits", async () => {
    const storage = new SQLiteStorage({ dbPath: ":memory:" });
    const db = storage.getRawDatabase();

    // Verify dedicated `version` column exists
    const cols = db.prepare("PRAGMA table_info(ai_sessions)").all() as Array<{ name: string }>;
    expect(cols.some((c) => c.name === "version")).toBe(true);

    // Verify redundant index was dropped
    const indexes = db
      .prepare("PRAGMA index_list(ai_session_messages)")
      .all() as Array<{ name: string }>;
    expect(indexes.some((i) => i.name === "idx_ai_session_messages_lookup")).toBe(false);

    // Save + CAS using version column
    const s = {
      userId: "u1",
      sessionId: "s1",
      messages: [
        { id: "m1", role: "user" as const, content: "hello", createdAt: 100 },
        { id: "m2", role: "assistant" as const, content: "hi", createdAt: 200 },
      ],
      version: 1,
      createdAt: 100,
      updatedAt: 200,
    };
    await storage.compareAndSwapSession(s, 0);
    const colVer = db
      .prepare("SELECT version FROM ai_sessions WHERE user_id = ? AND session_id = ?")
      .get("u1", "s1") as { version: number };
    expect(colVer.version).toBe(1);

    // Wrong expected version throws ConflictError
    await expect(storage.compareAndSwapSession({ ...s, version: 2 }, 99)).rejects.toBeInstanceOf(
      ConflictError
    );

    // Fast-path append works cleanly
    s.messages.push({ id: "m3", role: "user", content: "next", createdAt: 300 });
    s.version = 2;
    s.updatedAt = 300;
    await storage.compareAndSwapSession(s, 1);
    expect(storage.getMessageRowCount("u1", "s1")).toBe(3);

    // In-place middle-message edit is still caught and persisted accurately
    s.messages[0].content = "edited hello";
    s.version = 3;
    s.updatedAt = 400;
    await storage.compareAndSwapSession(s, 2);
    const loaded = await storage.loadSession("u1", "s1");
    expect(loaded?.messages[0].content).toBe("edited hello");
    expect(loaded?.version).toBe(3);

    // Stats + maintenance + FK cascade on delete
    expect(storage.getStorageStats()).toMatchObject({ sessionCount: 1, messageCount: 3 });
    storage.optimize();
    db.prepare("DELETE FROM ai_sessions WHERE user_id = 'u1' AND session_id = 's1'").run();
    expect(storage.getMessageRowCount("u1", "s1")).toBe(0);

    // pruneInactiveSessions removes stale sessions and cascades messages
    await storage.saveSession({
      userId: "u2",
      sessionId: "old",
      messages: [{ id: "o1", role: "user", content: "old", createdAt: 10 }],
      createdAt: 10,
      updatedAt: 10,
    });
    await storage.saveSession({
      userId: "u2",
      sessionId: "new",
      messages: [{ id: "n1", role: "user", content: "new", createdAt: 5000 }],
      createdAt: 5000,
      updatedAt: 5000,
    });
    expect(await storage.pruneInactiveSessions(1000)).toBe(1);
    expect(await storage.loadSession("u2", "old")).toBeNull();
    expect(storage.getMessageRowCount("u2", "old")).toBe(0);
    expect(await storage.loadSession("u2", "new")).not.toBeNull();

    storage.close();
  });

  it("uses external-content FTS5 triggers, FK cascades, and optional trigram tokenizer in SQLiteKnowledgeStore", () => {
    const store = new SQLiteKnowledgeStore({ dbPath: ":memory:", tokenizer: "trigram" });
    store.upsertKbSource({ id: "cn", mode: "rag", title: "中文规则" });
    store.upsertKbDocument({
      kbId: "cn",
      docId: "refund.md",
      contentHash: "h1",
      tokens: 20,
      chunks: [
        {
          heading: "退款规则",
          content: "VIP用户支持七天无理由退款政策说明。",
          tokens: 20,
        },
      ],
    });

    // Substring CJK search works via trigram FTS5
    const hits = store.searchKbChunks({ kbIds: ["cn"], query: "无理由退款", limit: 5 });
    expect(hits.length).toBe(1);
    expect(hits[0].matchedBy).toContain("fts");

    // Delete KB cascades docs -> chunks -> FTS5 delete trigger automatically
    expect(store.deleteKb("cn")).toBe(true);
    const afterHits = store.searchKbChunks({ kbIds: ["cn"], query: "无理由退款", limit: 5 });
    expect(afterHits).toHaveLength(0);

    // Tag pool FK cascade + trigger sync
    store.upsertTagDocument({
      scope: "user:u1",
      tags: ["notes"],
      docId: "ops.md",
      contentHash: "h2",
      tokens: 15,
      chunks: [{ heading: "部署", content: "发布前执行完整回归检查清单。", tokens: 15 }],
    });
    const tagHits = store.searchTagChunks({
      tags: [{ scope: "user:u1", tag: "notes" }],
      query: "回归检查",
      limit: 5,
    });
    expect(tagHits.length).toBe(1);
    expect(tagHits[0].matchedBy).toContain("fts");

    store.deleteTagSource("user:u1", "notes");
    expect(
      store.searchTagChunks({
        tags: [{ scope: "user:u1", tag: "notes" }],
        query: "回归检查",
        limit: 5,
      })
    ).toHaveLength(0);

    store.rebuildFTS();
    store.optimize();
    store.close();
  });

  it("supports rowid-aligned FTS5 trigram search and pruneEvents in SQLiteMemoryStorage", () => {
    const mem = new SQLiteMemoryStorage({ dbPath: ":memory:", tokenizer: "trigram" });
    const rec = mem.save({
      scope: "user:u1",
      tags: ["prefs"],
      summary: "用户偏爱极简深色主题编辑器配置",
      contentHash: "mh1",
      tokens: 12,
      keywords: ["深色主题", "编辑器"],
    });

    const ftsHits = mem.queryByFTS({
      scope: "user:u1",
      tags: ["prefs"],
      query: "深色主题",
      limit: 5,
    });
    expect(ftsHits).toHaveLength(1);
    expect(ftsHits[0].memory.id).toBe(rec.id);

    // Hard delete removes rowid-aligned FTS5 entry cleanly
    expect(mem.delete(rec.id, true)).toBe(true);
    expect(
      mem.queryByFTS({ scope: "user:u1", tags: ["prefs"], query: "深色主题", limit: 5 })
    ).toHaveLength(0);

    // pruneEvents caps audit table growth
    for (let i = 0; i < 10; i++) {
      mem.logEvent(`m_${i}`, "user:u1", "add", `event ${i}`);
    }
    const deleted = mem.pruneEvents({ maxEvents: 3 });
    expect(deleted).toBe(7);

    mem.optimize();
    mem.close();
  });
});
