import { describe, it, expect } from "vitest";
import { loadNodeSqlite } from "../../src/storage/sqlite-utils.js";
import {
  D1KnowledgeStore,
  type D1LikeDatabase,
  type D1LikePreparedStatement,
} from "../../src/core.js";

const DatabaseSync = loadNodeSqlite();

function createSqliteBackedD1(): { d1: D1LikeDatabase; raw: any } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON;");

  const makeStmt = (
    sql: string,
    bound: unknown[] = []
  ): D1LikePreparedStatement & { __sql: string; __bound: unknown[] } => ({
    __sql: sql,
    __bound: bound,
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T = Record<string, unknown>>() {
      return (raw.prepare(sql).get(...bound) ?? null) as T | null;
    },
    async run() {
      const info = raw.prepare(sql).run(...bound) as { changes?: number };
      return { success: true, meta: { changes: Number(info?.changes ?? 0) } };
    },
    async all<T = Record<string, unknown>>() {
      return { results: raw.prepare(sql).all(...bound) as T[] };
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

describe("D1KnowledgeStore (verified against real SQLite engine)", () => {
  it("isolates kb and tag pools with external-content FTS5 triggers and FK cascades", async () => {
    const { d1, raw } = createSqliteBackedD1();
    const store = new D1KnowledgeStore(d1);
    await store.init();

    const initialStats = await store.getStats();
    expect(initialStats.kb.hasFTS5).toBe(true);
    expect(initialStats.tag.hasFTS5).toBe(true);

    // Application KB pool
    await store.upsertKbSource({ id: "docs", mode: "rag", title: "Product Docs" });
    await store.upsertKbDocument({
      kbId: "docs",
      docId: "guide.md",
      contentHash: "h1",
      tokens: 20,
      chunks: [
        {
          heading: "Authentication",
          content: "Use bearer tokens for API authentication.",
          tokens: 20,
        },
      ],
    });
    const kbHits = await store.searchKbChunks({
      kbIds: ["docs"],
      query: "bearer authentication",
      limit: 5,
    });
    expect(kbHits).toHaveLength(1);
    expect(kbHits[0].matchedBy).toContain("fts");

    // Multi-tenant tag pool is isolated from kb pool
    await store.upsertTagDocument({
      scope: "user:u1",
      tags: ["ops"],
      docId: "runbook.md",
      contentHash: "h2",
      tokens: 15,
      chunks: [
        { heading: "Rollback", content: "Execute rollback script after smoke test.", tokens: 15 },
      ],
    });
    const tagHits = await store.searchTagChunks({
      tags: [{ scope: "user:u1", tag: "ops" }],
      query: "rollback script",
      limit: 5,
    });
    expect(tagHits).toHaveLength(1);
    expect(tagHits[0].matchedBy).toContain("fts");

    // Cross-tenant search returns empty
    expect(
      await store.searchTagChunks({
        tags: [{ scope: "user:u2", tag: "ops" }],
        query: "rollback script",
        limit: 5,
      })
    ).toHaveLength(0);

    // Cross-tag overwrite protection
    await expect(
      store.upsertTagDocument({
        scope: "user:u1",
        tags: ["other"],
        docId: "runbook.md",
        contentHash: "h3",
        tokens: 5,
        chunks: [{ heading: "Hijack", content: "evil", tokens: 5 }],
      })
    ).rejects.toThrow(/refusing cross-tag overwrite/);

    // Cascades delete docs -> chunks -> FTS5 trigger
    expect(await store.deleteKb("docs")).toBe(true);
    expect(await store.searchKbChunks({ kbIds: ["docs"], query: "bearer", limit: 5 })).toHaveLength(0);

    expect(await store.deleteTagSource("user:u1", "ops")).toBe(true);
    expect(
      await store.searchTagChunks({
        tags: [{ scope: "user:u1", tag: "ops" }],
        query: "rollback",
        limit: 5,
      })
    ).toHaveLength(0);

    raw.close();
  });
});
