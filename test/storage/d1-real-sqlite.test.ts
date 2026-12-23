import { describe, it, expect } from "vitest";
import { loadNodeSqlite } from "../../src/storage/sqlite-utils.js";
import {
  ConflictError,
  D1MemoryStorage,
  D1Storage,
  MemoryManager,
  parseScopedTag,
  type D1LikeDatabase,
  type D1LikePreparedStatement,
  type SessionData,
} from "../../src/core.js";

const DatabaseSync = loadNodeSqlite();

/**
 * Wraps a real `node:sqlite` DatabaseSync handle behind the exact `D1LikeDatabase` contract
 * so every SQL statement, FK cascade, CAS clause, batch, and FTS5 query runs on real SQLite.
 */
function createSqliteBackedD1(): { d1: D1LikeDatabase; raw: any } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON;");

  const makeStmt = (sql: string, bound: unknown[] = []): D1LikePreparedStatement & { __sql: string; __bound: unknown[] } => ({
    __sql: sql,
    __bound: bound,
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T = Record<string, unknown>>() {
      const row = raw.prepare(sql).get(...bound);
      return (row ?? null) as T | null;
    },
    async run() {
      const info = raw.prepare(sql).run(...bound) as { changes?: number };
      return { success: true, meta: { changes: Number(info?.changes ?? 0) } };
    },
    async all<T = Record<string, unknown>>() {
      const results = raw.prepare(sql).all(...bound) as T[];
      return { results };
    },
  });

  const d1: D1LikeDatabase = {
    prepare: (sql) => makeStmt(sql),
    async exec(sql) {
      raw.exec(sql);
    },
    async batch(stmts) {
      raw.exec("BEGIN IMMEDIATE;");
      try {
        const out = [];
        for (const s of stmts as unknown as Array<{ __sql: string; __bound: unknown[] }>) {
          const info = raw.prepare(s.__sql).run(...s.__bound) as { changes?: number };
          out.push({ success: true, meta: { changes: Number(info?.changes ?? 0) } });
        }
        raw.exec("COMMIT;");
        return out;
      } catch (err) {
        raw.exec("ROLLBACK;");
        throw err;
      }
    },
  };

  return { d1, raw };
}

describe("D1Storage & D1MemoryStorage (verified against real SQLite engine)", () => {
  it("D1Storage runs normalized message rows, version column CAS, appendMessages, search, and FK cascade", async () => {
    const { d1, raw } = createSqliteBackedD1();
    const store = new D1Storage(d1);
    await store.init();

    const s1: SessionData = {
      userId: "u1",
      sessionId: "edge-1",
      systemContext: "sys",
      messages: [
        { id: "m1", role: "user", content: "hello cloudflare", createdAt: 100 },
        { id: "m2", role: "assistant", content: "hi there", createdAt: 200 },
      ],
      version: 1,
      createdAt: 100,
      updatedAt: 200,
    };

    await store.compareAndSwapSession(s1, 0);
    expect(await store.getMessageRowCount("u1", "edge-1")).toBe(2);

    // Wrong expected version throws ConflictError
    await expect(store.compareAndSwapSession({ ...s1, version: 2 }, 9)).rejects.toBeInstanceOf(
      ConflictError
    );

    // O(delta) appendMessages
    await store.appendMessages("u1", "edge-1", [
      { id: "m3", role: "user", content: "billing invoice", createdAt: 300 },
    ]);
    expect(await store.getMessageRowCount("u1", "edge-1")).toBe(3);

    const loaded = await store.loadSession("u1", "edge-1");
    expect(loaded?.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(loaded?.version).toBe(1);

    // listSessions searches normalized message rows and batch-loads them
    const found = await store.listSessions("u1", { search: "invoice" });
    expect(found).toHaveLength(1);
    expect(found[0].messages).toHaveLength(3);

    // pruneInactiveSessions cascades message deletion via FK
    await store.saveSession({
      userId: "u1",
      sessionId: "stale",
      messages: [{ id: "x1", role: "user", content: "old", createdAt: 10 }],
      createdAt: 10,
      updatedAt: 10,
    });
    expect(await store.pruneInactiveSessions(100)).toBe(1);
    expect(await store.getMessageRowCount("u1", "stale")).toBe(0);

    // deleteSession cleans up cleanly
    expect(await store.deleteSession("u1", "edge-1")).toBe(true);
    expect(await store.getMessageRowCount("u1", "edge-1")).toBe(0);

    raw.close();
  });

  it("D1MemoryStorage runs full persistent memory lifecycle with FTS5 + MemoryManager inside ai-session/core", async () => {
    const { d1, raw } = createSqliteBackedD1();
    const store = new D1MemoryStorage(d1);
    await store.init();
    expect(store.supportsFTS5()).toBe(true);

    const mgr = new MemoryManager(store);
    const tag = parseScopedTag("coding", "u1");
    const saved = await mgr.ingest({
      tags: [tag],
      summary: "User prefers TypeScript strict mode and Vitest testing",
      kind: "preference",
      importance: 0.9,
      keywords: ["typescript", "strict", "vitest"],
    });
    expect(saved).toHaveLength(1);

    const kwHits = await store.queryByKeywords({
      scope: "user:u1",
      tags: ["coding"],
      keywords: ["typescript"],
    });
    expect(kwHits).toHaveLength(1);

    const ftsHits = await store.queryByFTS({
      scope: "user:u1",
      tags: ["coding"],
      query: "vitest strict",
    });
    expect(ftsHits).toHaveLength(1);
    expect(ftsHits[0].memory.id).toBe(saved[0].id);

    const retrieved = await mgr.retriever.retrieve({
      query: "typescript",
      readTags: [tag],
    });
    expect(retrieved.memories).toHaveLength(1);

    // Tag governance + event pruning
    expect(await store.renameTag("user:u1", "coding", "dev")).toBe(1);
    expect((await store.listTags("user:u1")).map((t) => t.tag)).toEqual(["dev"]);

    for (let i = 0; i < 6; i++) {
      await store.logEvent(saved[0].id, "user:u1", "add", `ev-${i}`);
    }
    // 1 event logged by mgr.ingest() + 6 explicit logEvent() calls = 7 total -> keep 2 deletes 5
    expect(await store.pruneEvents({ maxEvents: 2 })).toBe(5);
    expect(await store.getEvents(saved[0].id)).toHaveLength(2);

    // Hard delete cleans FTS5
    expect(await store.delete(saved[0].id, true)).toBe(true);
    expect(
      await store.queryByFTS({ scope: "user:u1", tags: ["dev"], query: "vitest" })
    ).toHaveLength(0);

    raw.close();
  });
});
