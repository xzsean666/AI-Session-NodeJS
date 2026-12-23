import { describe, it, expect } from "vitest";
import {
  D1Storage,
  InvalidRequestError,
  PostgresStorage,
  RedisStorage,
  SessionNotFoundError,
  type D1LikeDatabase,
  type PgLikePool,
  type RedisLikeClient,
  type SessionData,
} from "../../src/index.js";

function makeSession(userId: string, sessionId: string, text: string, ts = 1000): SessionData {
  return {
    userId,
    sessionId,
    systemContext: "sys",
    messages: [{ id: `m_${ts}`, role: "user", content: text, createdAt: ts }],
    createdAt: ts,
    updatedAt: ts,
  };
}

describe("Built-in Distributed Storage Adapters", () => {
  it("RedisStorage supports CRUD, TTL, lazy expired index cleanup, search, and pagination (ioredis & node-redis style)", async () => {
    const kv = new Map<string, string>();
    const sets = new Map<string, Set<string>>();
    const ttls = new Map<string, number>();

    const mockRedis: RedisLikeClient = {
      get: async (k) => kv.get(k) ?? null,
      set: async (k, v, mode, sec) => {
        kv.set(k, v);
        if (mode === "EX" && typeof sec === "number") ttls.set(k, sec);
        return "OK";
      },
      del: async (...keys) => {
        let n = 0;
        for (const k of keys) if (kv.delete(k)) n++;
        return n;
      },
      exists: async (...keys) => keys.filter((k) => kv.has(k)).length,
      sAdd: async (k, m) => {
        const s = sets.get(k) ?? new Set<string>();
        for (const item of Array.isArray(m) ? m : [m]) s.add(item);
        sets.set(k, s);
        return 1;
      },
      sRem: async (k, m) => {
        let removed = 0;
        for (const item of Array.isArray(m) ? m : [m]) {
          if (sets.get(k)?.delete(item)) removed++;
        }
        return removed;
      },
      sMembers: async (k) => Array.from(sets.get(k) ?? []),
      mGet: async (keys) => keys.map((k) => kv.get(k) ?? null),
    };

    const store = new RedisStorage(mockRedis, { prefix: "test", ttlSeconds: 300 });
    const s1 = makeSession("u1", "s1", "hello redis", 1000);
    const s2 = makeSession("u1", "s2", "billing question", 2000);

    await expect(store.updateSession(s1)).rejects.toBeInstanceOf(SessionNotFoundError);

    await store.saveSession(s1);
    await store.saveSession(s2);
    expect(ttls.get("test:s:u1:s1")).toBe(300);

    expect(await store.loadSession("", "s1")).toBeNull();
    expect((await store.loadSession("u1", "s1"))?.messages[0].content).toBe("hello redis");

    s1.updatedAt = 3000;
    s1.messages.push({ id: "m2", role: "assistant", content: "world", createdAt: 3000 });
    await store.updateSession(s1);

    const listed = await store.listSessions("u1", { sortBy: "updatedAt", sortOrder: "desc", limit: 1 });
    expect(listed).toHaveLength(1);
    expect(listed[0].sessionId).toBe("s1");

    const searched = await store.listSessions("u1", { search: "billing" });
    expect(searched.map((s) => s.sessionId)).toEqual(["s2"]);

    // Simulate TTL expiry on s2 -> listSessions lazily prunes index
    kv.delete("test:s:u1:s2");
    const afterExpiry = await store.listSessions("u1");
    expect(afterExpiry.map((s) => s.sessionId)).toEqual(["s1"]);
    expect(sets.get("test:u:u1")?.has("s2")).toBe(false);

    expect(await store.deleteSession("u1", "s1")).toBe(true);
    expect(await store.deleteSession("u1", "s1")).toBe(false);
  });

  it("RedisStorage uses { EX } options object for node-redis v4+ clients", async () => {
    const calls: unknown[][] = [];
    const mockNodeRedis: RedisLikeClient = {
      isOpen: true,
      get: async () => null,
      set: async (...args: unknown[]) => {
        calls.push(args);
        return "OK";
      },
      del: async () => 1,
      sAdd: async () => 1,
    };

    const store = new RedisStorage(mockNodeRedis, { prefix: "nr", ttlSeconds: 120 });
    await store.saveSession(makeSession("u1", "s1", "hello node-redis", 1000));
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("nr:s:u1:s1");
    expect(calls[0][2]).toEqual({ EX: 120 });
  });

  it("D1Storage init() fallback creates both table and index when db.exec is absent", async () => {
    const preparedSql: string[] = [];
    const mockD1NoExec: D1LikeDatabase = {
      prepare: (sql) => {
        preparedSql.push(sql);
        const stmt = {
          bind: () => stmt,
          first: async () => null,
          run: async () => ({ success: true, meta: { changes: 0 } }),
          all: async () => ({ results: [] }),
        };
        return stmt;
      },
    };

    const store = new D1Storage(mockD1NoExec, { tableName: "edge_sessions" });
    await store.init();
    expect(preparedSql.some((s) => s.includes("CREATE TABLE IF NOT EXISTS edge_sessions"))).toBe(true);
    expect(preparedSql.some((s) => s.includes("CREATE INDEX IF NOT EXISTS idx_edge_sessions_user_updated"))).toBe(true);
  });

  it("D1Storage executes parameterized CRUD, init DDL, and validates tableName", async () => {
    expect(() => new D1Storage({} as any, { tableName: "bad; DROP TABLE" })).toThrow(InvalidRequestError);

    const rows = new Map<string, { data: string; version: number; created_at: number; updated_at: number }>();
    const msgRows = new Map<string, Array<{ seq: number; id: string; payload: string }>>();
    const executedSql: string[] = [];

    const mockD1: D1LikeDatabase = {
      exec: async (sql) => {
        executedSql.push(sql);
      },
      prepare: (sql) => {
        let bound: unknown[] = [];
        const stmt = {
          bind: (...vals: unknown[]) => {
            bound = vals;
            return stmt;
          },
          first: async <T = any>() => {
            if (sql.includes("SELECT data")) {
              const row = rows.get(`${bound[0]}\0${bound[1]}`);
              return (row ? { data: row.data, version: row.version } : null) as T | null;
            }
            return null;
          },
          run: async () => {
            if (sql.includes("INSERT INTO custom_sessions_messages")) {
              const key = `${bound[0]}\0${bound[1]}`;
              const list = msgRows.get(key) ?? [];
              list.push({ seq: Number(bound[2]), id: String(bound[3]), payload: String(bound[5]) });
              msgRows.set(key, list);
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.includes("INSERT INTO custom_sessions")) {
              rows.set(`${bound[0]}\0${bound[1]}`, {
                data: String(bound[2]),
                version: Number(bound[3]),
                created_at: Number(bound[4]),
                updated_at: Number(bound[5]),
              });
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.includes("UPDATE custom_sessions")) {
              const key = `${bound[3]}\0${bound[4]}`;
              const existing = rows.get(key);
              if (!existing) return { success: true, meta: { changes: 0 } };
              rows.set(key, {
                ...existing,
                data: String(bound[0]),
                version: Number(bound[1]),
                updated_at: Number(bound[2]),
              });
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.includes("DELETE FROM custom_sessions_messages")) {
              msgRows.delete(`${bound[0]}\0${bound[1]}`);
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.includes("DELETE FROM custom_sessions")) {
              const ok = rows.delete(`${bound[0]}\0${bound[1]}`);
              return { success: true, meta: { changes: ok ? 1 : 0 } };
            }
            return { success: true, meta: { changes: 0 } };
          },
          all: async <T = any>() => {
            if (sql.includes("PRAGMA table_info")) return { results: [] as T[] };
            if (sql.includes("FROM custom_sessions_messages")) {
              const key = `${bound[0]}\0${bound[1]}`;
              return { results: (msgRows.get(key) ?? []) as T[] };
            }
            const userId = String(bound[0]);
            const matches = Array.from(rows.entries())
              .filter(([k]) => k.startsWith(`${userId}\0`))
              .map(([, v]) => ({ data: v.data, version: v.version })) as T[];
            return { results: matches };
          },
        };
        return stmt;
      },
    };

    const store = new D1Storage(mockD1, { tableName: "custom_sessions" });
    await store.init();
    expect(executedSql[0]).toContain("CREATE TABLE IF NOT EXISTS custom_sessions");
    expect(executedSql[0]).toContain("CREATE TABLE IF NOT EXISTS custom_sessions_messages");

    const s1 = makeSession("u1", "s1", "hello d1", 100);
    await expect(store.updateSession(s1)).rejects.toBeInstanceOf(SessionNotFoundError);
    await store.saveSession(s1);
    expect((await store.loadSession("u1", "s1"))?.sessionId).toBe("s1");

    s1.updatedAt = 200;
    await store.updateSession(s1);
    expect((await store.listSessions("u1")).length).toBe(1);
    expect(await store.deleteSession("u1", "s1")).toBe(true);
    expect(await store.loadSession("u1", "s1")).toBeNull();
  });

  it("PostgresStorage executes parameterized JSONB CRUD with normalized messages, init DDL, and validates tableName", async () => {
    expect(() => new PostgresStorage({} as any, { tableName: "invalid-name!" })).toThrow(
      InvalidRequestError
    );

    const rows = new Map<string, { data: SessionData; version: number }>();
    const msgRows = new Map<string, Array<{ seq: number; id: string; payload: string }>>();
    const queries: Array<{ sql: string; values?: unknown[] }> = [];

    const mockPool: PgLikePool = {
      query: async (sql, values) => {
        queries.push({ sql, values });
        if (sql.includes("CREATE TABLE") || sql.includes("CREATE INDEX") || sql.includes("ALTER TABLE")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("INSERT INTO ai_session_messages")) {
          const key = `${values?.[0]}\0${values?.[1]}`;
          const list = msgRows.get(key) ?? [];
          for (let i = 0; i < (values?.length ?? 0); i += 7) {
            list.push({
              seq: Number(values?.[i + 2]),
              id: String(values?.[i + 3]),
              payload: String(values?.[i + 5]),
            });
          }
          msgRows.set(key, list);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO ai_sessions")) {
          const parsed = JSON.parse(String(values?.[2])) as SessionData;
          rows.set(`${values?.[0]}\0${values?.[1]}`, { data: parsed, version: Number(values?.[3] ?? 0) });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("SELECT seq, id, payload")) {
          const list = msgRows.get(`${values?.[0]}\0${values?.[1]}`) ?? [];
          return { rows: list as any, rowCount: list.length };
        }
        if (sql.includes("SELECT payload FROM ai_session_messages")) {
          const list = msgRows.get(`${values?.[0]}\0${values?.[1]}`) ?? [];
          return { rows: list.map((r) => ({ payload: r.payload })) as any, rowCount: list.length };
        }
        if (sql.includes("ANY($2::text[])")) {
          const userId = String(values?.[0]);
          const ids = (values?.[1] as string[]) ?? [];
          const out: any[] = [];
          for (const sid of ids) {
            for (const r of msgRows.get(`${userId}\0${sid}`) ?? []) {
              out.push({ session_id: sid, payload: r.payload });
            }
          }
          return { rows: out, rowCount: out.length };
        }
        if (sql.includes("SELECT data, version") && !sql.includes("ORDER BY")) {
          const found = rows.get(`${values?.[0]}\0${values?.[1]}`);
          return { rows: found ? [found as any] : [], rowCount: found ? 1 : 0 };
        }
        if (sql.includes("UPDATE ai_sessions")) {
          const key = `${values?.[3]}\0${values?.[4]}`;
          if (!rows.has(key)) return { rows: [], rowCount: 0 };
          rows.set(key, {
            data: JSON.parse(String(values?.[0])) as SessionData,
            version: Number(values?.[1] ?? 0),
          });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("DELETE FROM ai_session_messages")) {
          msgRows.delete(`${values?.[0]}\0${values?.[1]}`);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("DELETE FROM ai_sessions")) {
          const key = `${values?.[0]}\0${values?.[1]}`;
          const ok = rows.delete(key);
          msgRows.delete(key);
          return { rows: [], rowCount: ok ? 1 : 0 };
        }
        if (sql.includes("ORDER BY")) {
          const userId = String(values?.[0]);
          const matched = Array.from(rows.values()).filter((r) => r.data.userId === userId);
          return { rows: matched as any, rowCount: matched.length };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const store = new PostgresStorage(mockPool);
    await store.init();
    expect(queries[0].sql).toContain("JSONB NOT NULL");
    expect(queries.some((q) => q.sql.includes("ai_session_messages"))).toBe(true);

    const s1 = makeSession("u1", "pg1", "hello pg", 500);
    await expect(store.updateSession(s1)).rejects.toBeInstanceOf(SessionNotFoundError);
    await store.saveSession(s1);
    expect((await store.loadSession("u1", "pg1"))?.messages[0].content).toBe("hello pg");

    s1.messages.push({ id: "m2", role: "assistant", content: "ok", createdAt: 600 });
    await store.updateSession(s1);
    expect((await store.loadSession("u1", "pg1"))?.messages).toHaveLength(2);
    expect((await store.listSessions("u1", { search: "hello", limit: 5, offset: 0 })).length).toBe(1);
    expect(await store.deleteSession("u1", "pg1")).toBe(true);
  });
});
